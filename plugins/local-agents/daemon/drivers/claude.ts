// Claude Code, driven through its stream-json mode (verified against `claude` 2.1.325):
//   claude --print --input-format stream-json --output-format stream-json --verbose
//          --include-partial-messages --permission-prompt-tool stdio
//          [--model M] [--effort E] [--permission-mode P | --dangerously-skip-permissions]
//          (--session-id ID | --resume ID)
// One user message per stdin line; the output lines are `system` (init), `stream_event` (partial
// text), `assistant` / `user` (messages, tool calls and results) and `result` (turn end). With
// `--permission-prompt-tool stdio` a permission prompt arrives as a `can_use_tool` control request
// on stdout and is answered with a control response on stdin; an interrupt is a control request.
// Usage: the `get_usage` control request (plan limits, no model call).

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { safeId } from "../events.js";
import { vendorFailure } from "../failure.js";
import type {
  ChoiceOption,
  DriverSink,
  IdleCatalogScope,
  UsageReport,
  UsageWindow,
} from "../protocol.js";
import {
  BaseDriver,
  checkChoices,
  type DriverContext,
  errorText,
  LaunchError,
  newNonce,
} from "./base.js";
import {
  isoTime,
  killTree,
  percent,
  readLines,
  spawnAgent,
  spawned,
  summarize,
  tail,
  withTimeout,
} from "./process.js";
import { SessionCommands } from "./session-commands.js";

/** A value passed after a flag: never something the CLI could read as a flag of its own. */
const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;

export function checkValue(what: string, value: string): string {
  if (!SAFE_VALUE.test(value))
    throw new LaunchError(`The ${what} "${value.slice(0, 40)}" is not valid.`, "invalid_config");
  return value;
}

/** The arguments of a conversation's Claude Code process. */
export function claudeArgs(
  o: { model?: string; effort?: string },
  native: import("@capybara-hq/plugin-sdk").LocalAgentModeSpec["native"],
  sessionId: string,
  resume: boolean,
): string[] {
  const args = [
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
  ];
  if (o.model !== undefined) args.push("--model", checkValue("model", o.model));
  if (o.effort !== undefined) args.push("--effort", checkValue("effort", o.effort));
  args.push(...native.launchArgs);
  args.push(resume ? "--resume" : "--session-id", checkValue("session id", sessionId));
  return args;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

/** Partial text sent for live display stops past this (the final text still arrives). */
const DELTA_MAX_CHARS = 16 * 1024;

interface OpenRequest {
  controlId: string;
  input: Json;
  suggestions: unknown[];
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((c) => (obj(c)?.type === "text" ? (str(obj(c)?.text) ?? "") : ""))
      .filter((t) => t !== "")
      .join("\n");
  return "";
}

/** Use only the CLI initialization and login environment, never credential files. */
export function claudeLoggedOut(init: Json, env: Record<string, string | undefined>) {
  const account = obj(init.account);
  if ((account?.tokenSource ?? init.tokenSource) !== "none" || env.ANTHROPIC_API_KEY?.trim())
    return false;
  const configured = (value: unknown) =>
    value === true || (typeof value === "string" && value.trim() !== "" && value !== "none");
  return ![account?.apiKeySource, init.apiKeySource, account?.apiKeyHelper, init.apiKeyHelper].some(
    configured,
  );
}

type ClaudeInput = {
  uuid: string;
  session: string | undefined;
  changed: boolean;
  acknowledged: boolean;
  uncertainEnd?: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Only one prompt is ever submitted at a time. A merged reply may finish the prompt
// but cannot establish which input is being processed. Older builds omit both fields.
function inputEcho(m: Json, input: ClaudeInput): "current" | "other" | "unknown" | "ambiguous" {
  const id = m.user_message_uuid;
  const ids = m.user_message_uuids;
  if (ids !== undefined) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 64 ||
      !ids.every((item) => typeof item === "string" && UUID.test(item))
    )
      return "ambiguous";
    const unique = new Set(ids);
    if (!unique.has(input.uuid) && id !== input.uuid) return "other";
    if (unique.size !== ids.length || !unique.has(id) || !unique.has(input.uuid))
      return "ambiguous";
    if (ids.length !== 1) return "unknown";
  }
  if (id === undefined) return "unknown";
  if (id !== input.uuid) return typeof id === "string" && UUID.test(id) ? "other" : "ambiguous";
  return m.resume_reason === undefined ? "current" : "unknown";
}

function mainReply(m: Json) {
  if (m.parent_tool_use_id !== null) return false;
  if (m.type === "assistant") {
    const message = obj(m.message);
    return !!str(message?.id) && Array.isArray(message?.content);
  }
  const event = obj(m.event);
  return event?.type === "message_start" && !!str(obj(event.message)?.id);
}

export class ClaudeDriver extends BaseDriver {
  private initialized: ((info: Json) => void) | undefined;
  protected readonly requests = new Map<string, OpenRequest>();
  private readonly partial = new Map<string, string>();
  /** Content blocks seen per assistant message id (a block's index in the message). */
  private readonly blocks = new Map<string, number>();
  private readonly tools = new Map<string, string>();
  private currentMessage: string | undefined;
  private input: ClaudeInput | undefined;
  private interrupting = false;
  private launchSession: string | undefined;
  private controlSeq = 0;
  private commands: SessionCommands | undefined;
  private readonly commandConflicts = new Set<string>();
  private commandScope: ClaudeDriver["opts"];

  private liveCommands() {
    const child = this.proc;
    if (
      !child ||
      child.killed ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !child.stdin.writable ||
      !child.stdout.readable ||
      this.opts !== this.commandScope ||
      this.launchSession !== this.sessionId
    )
      return undefined;
    return this.commands;
  }

  commandSnapshot() {
    return this.liveCommands()?.read(this.epoch, this.sessionId);
  }

  idleCommands(scope: IdleCatalogScope) {
    return this.captureIdleCatalog(scope, () =>
      this.commandConflicts.size ? undefined : this.liveCommands(),
    );
  }

  override observe() {
    if (this.input?.changed || this.interrupting || (this.busy && this.input?.uncertainEnd))
      return undefined;
    return super.observe();
  }

  constructor(ctx: DriverContext, sink: DriverSink) {
    super("claude", ctx, sink);
  }

  protected async reattach(): Promise<boolean> {
    // Claude Code takes the session up when the next message starts it with --resume
    await this.checkDedicatedVersion(this.binary());
    return true;
  }

  protected async beginTurn(text: string): Promise<void> {
    const proc = this.proc ?? (await this.launch());
    this.checkDelivery();
    this.interrupting = false;
    this.input = {
      uuid: randomUUID(),
      session: this.sessionId,
      changed: false,
      acknowledged: false,
    };
    proc.stdin.write(
      `${JSON.stringify({
        type: "user",
        uuid: this.input.uuid,
        message: { role: "user", content: [{ type: "text", text }] },
        parent_tool_use_id: null,
        session_id: this.sessionId,
      })}\n`,
    );
  }

  protected async cancelTurn(): Promise<void> {
    this.interrupting = true;
    this.observationChanged();
    this.control({ subtype: "interrupt" });
  }

  protected onProcessGone(): void {
    this.commands?.reset();
    this.commands = undefined;
    this.commandScope = undefined;
    this.input = undefined;
    this.initialized?.({});
    this.initialized = undefined;
    this.requests.clear();
    this.partial.clear();
    this.tools.clear();
  }

  protected onTurnEnded(): void {
    this.requests.clear();
    this.partial.clear();
    this.blocks.clear();
    this.tools.clear();
  }

  async answer(requestId: string, optionId: string): Promise<boolean> {
    const r = this.requests.get(requestId);
    if (r === undefined) return false; // answered already, or its turn is over
    let response: Json;
    if (optionId === "allow") response = { behavior: "allow", updatedInput: r.input };
    else if (optionId === "allow-session")
      response = {
        behavior: "allow",
        updatedInput: r.input,
        updatedPermissions: r.suggestions.map((s) => ({
          ...(obj(s) ?? {}),
          destination: "session",
        })),
      };
    else if (optionId === "deny")
      response = { behavior: "deny", message: "The person denied this request." };
    else throw new Error(`Unknown option "${optionId}".`);
    this.requests.delete(requestId);
    this.write({
      type: "control_response",
      response: { subtype: "success", request_id: r.controlId, response },
    });
    return true;
  }

  private write(body: Json): void {
    const proc = this.proc;
    if (proc !== undefined && !proc.stdin.destroyed) proc.stdin.write(`${JSON.stringify(body)}\n`);
  }

  private control(request: Json): void {
    this.controlSeq += 1;
    this.write({ type: "control_request", request_id: `cap-${this.controlSeq}`, request });
  }

  private async launch(): Promise<ChildProcessWithoutNullStreams> {
    const opts = this.opts;
    if (opts === undefined) throw new Error("This conversation has not started.");
    const file = this.binary();
    const { native } = this.admittedMode();
    const original = await this.checkDedicatedVersion(file);
    this.claimLaunch(original);
    const resume = this.sessionId !== undefined;
    const sessionId = this.sessionId ?? randomUUID();
    this.launchSession = sessionId;
    const args = claudeArgs(opts, native, sessionId, resume);
    const proc = spawnAgent(original.file, args, { cwd: opts.cwd, env: this.ctx.env }, (child) =>
      this.recordLaunch(child),
    );
    const epoch = this.epoch;
    this.nonce = newNonce();
    const stderr = tail(proc.stderr);
    try {
      await spawned(proc);
    } catch (e) {
      throw new LaunchError(
        `Claude Code could not start: ${errorText(e)}`,
        (e as NodeJS.ErrnoException).code === "ENOENT" ? "not_installed" : "start_failed",
      );
    }
    await this.keepIfCurrent(epoch, proc);
    this.proc = proc;
    // A natural exit retires this process without advancing the stop epoch.
    const commands = new SessionCommands("claude", epoch, sessionId);
    this.commandConflicts.clear();
    this.commands = commands;
    readLines(proc.stdout, (line) => {
      if (this.commands === commands) this.onLine(line, epoch);
    });
    proc.once("close", (code, signal) => {
      if (this.commands !== commands) return;
      this.processExited(epoch, stderr() || `it exited (${signal ?? `code ${code}`}).`);
    });
    // Correlate the response on the admitted process before sending any user text.
    const init = new Promise<Json>((resolve) => {
      this.initialized = resolve;
    });
    this.write({
      type: "control_request",
      request_id: "login-init",
      request: { subtype: "initialize" },
    });
    const info = await withTimeout(
      init,
      this.ms(10000),
      "Claude Code did not report login status.",
    ).catch(() => ({}));
    this.initialized = undefined;
    await this.keepIfCurrent(epoch, proc);
    if (this.proc !== proc)
      throw new LaunchError("Claude Code exited during initialization.", "process_exited");
    if (claudeLoggedOut(info, this.ctx.env)) {
      await this.stop();
      throw new LaunchError(
        "Claude Code is not logged in. Run `claude` on this computer and sign in.",
        "not_logged_in",
      );
    }
    if (!resume) {
      try {
        const offered = claudeModels(info);
        const useDefault = opts.model === undefined && opts.effort !== undefined;
        checkChoices(useDefault ? { ...opts, model: "default" } : opts, offered);
      } catch (error) {
        await this.stop();
        throw error;
      }
      this.sessionId = sessionId;
      this.emit({ type: "session", sessionId });
    }
    this.commandScope = opts;
    commands.confirm(epoch, sessionId);
    return proc;
  }

  private onLine(line: string, epoch: number): void {
    if (epoch !== this.epoch) return;
    let m: Json | undefined;
    try {
      // a line that is not a JSON object (`null`, a number, a list) is not a protocol line
      m = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (m === undefined) return;
    switch (m.type) {
      case "control_response": {
        const r = obj(m.response);
        if (r?.request_id === "login-init")
          this.initialized?.(r.subtype === "success" ? (obj(r.response) ?? {}) : {});
        return;
      }
      case "auth_status":
        this.commands?.clear(epoch);
        return;
      case "system":
        this.onSystem(m);
        return;
      case "stream_event":
        if (this.acceptReply(m)) this.onStreamEvent(obj(m.event));
        return;
      case "assistant":
        if (this.acceptReply(m)) this.onAssistant(obj(m.message));
        return;
      case "user":
        if (m.parent_tool_use_id == null) this.onToolResults(obj(m.message));
        return;
      case "result":
        if (this.acceptReply(m)) this.onResult(m);
        return;
      case "control_request":
        this.onControlRequest(str(m.request_id), obj(m.request));
        return;
      case "control_cancel_request":
        this.cancelRequest(str(m.request_id));
        return;
      default:
    }
  }

  // A partial report cannot undo a contradiction from an earlier frame.
  // Retain only field names, never account data or provider payloads.
  private checkCommandScope(m: Json, id: string | undefined) {
    if (m.parent_tool_use_id != null || (id && id !== this.launchSession)) return;
    const check = (key: string, expected: string | undefined) => {
      if (m[key] === undefined || expected === undefined) return;
      if (m[key] !== expected) this.commandConflicts.add(key);
      else if (id && id === this.launchSession) this.commandConflicts.delete(key);
    };
    check("permissionMode", this.opts?.mode);
    check("model", this.opts?.model);
    check("effort", this.opts?.effort);
  }

  private onSystem(m: Json): void {
    const id = str(m.session_id);
    this.checkCommandScope(m, id);
    if (m.subtype !== "init") {
      if (
        m.permissionMode !== undefined ||
        m.model !== undefined ||
        m.effort !== undefined ||
        m.account !== undefined
      )
        this.commands?.clear(this.epoch);
      return;
    }
    const cwdChanged = m.cwd !== undefined && m.cwd !== this.opts?.cwd;
    if (cwdChanged || (id && id !== this.launchSession)) {
      this.commands?.reset();
      this.launchSession = undefined;
      this.resumeProof = undefined;
    }
    if (m.parent_tool_use_id == null) {
      if (id && id === this.sessionId && id === this.launchSession)
        this.commands?.observe(this.epoch, id, m.slash_commands);
      else this.commands?.clear(this.epoch);
    }
    if (!id || id === this.sessionId) return;
    if (this.input && !this.input.changed) {
      this.input.changed = true;
      this.observationChanged();
    }
    this.sessionId = id;
    this.emit({ type: "session", sessionId: id });
  }

  private onStreamEvent(e: Json | undefined): void {
    if (e === undefined) return;
    if (e.type === "message_start") {
      this.currentMessage = str(obj(e.message)?.id);
      return;
    }
    const delta = obj(e.delta);
    if (e.type !== "content_block_delta" || delta?.type !== "text_delta") return;
    if (this.currentMessage === undefined || typeof e.index !== "number") return;
    const id = `${this.currentMessage}-${e.index}`;
    const before = this.partial.get(id) ?? "";
    // past the live-display limit nothing more is kept (the final message carries the text)
    if (before.length > DELTA_MAX_CHARS) return;
    const text = before + (str(delta.text) ?? "");
    this.partial.set(id, text);
    if (text.length <= DELTA_MAX_CHARS) this.emit({ type: "delta", messageId: id, text });
  }

  private onAssistant(message: Json | undefined): void {
    const id = str(message?.id);
    const content = message?.content;
    if (id === undefined || !Array.isArray(content)) return;
    for (const raw of content) {
      const block = obj(raw);
      const index = this.blocks.get(id) ?? 0;
      this.blocks.set(id, index + 1);
      if (block === undefined) continue;
      if (block.type === "text") {
        const text = str(block.text) ?? "";
        if (text.trim() !== "") this.emit({ type: "message", messageId: `${id}-${index}`, text });
      } else if (block.type === "tool_use") {
        const toolId = str(block.id);
        if (toolId === undefined) continue;
        const name = str(block.name) ?? "Tool";
        const what = summarize(block.input, 120);
        const title = what === "" ? name : `${name}: ${what}`;
        this.tools.set(toolId, title);
        this.emit({
          type: "activity",
          activityId: toolId,
          title,
          detail: summarize(block.input, 4000),
          status: "running",
        });
      }
    }
  }

  private onToolResults(message: Json | undefined): void {
    const content = message?.content;
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      const block = obj(raw);
      if (block?.type !== "tool_result") continue;
      const toolId = str(block.tool_use_id);
      if (toolId === undefined) continue;
      const title = this.tools.get(toolId) ?? "Tool";
      this.tools.delete(toolId);
      this.emit({
        type: "activity",
        activityId: toolId,
        title,
        detail: toolResultText(block.content),
        status: block.is_error === true ? "failed" : "done",
      });
    }
  }

  private acceptReply(m: Json): boolean {
    if (!this.busy || !this.input || m.parent_tool_use_id != null) return false;
    const echo = inputEcho(m, this.input);
    if (echo === "other") return false;
    if (typeof m.session_id === "string" && m.session_id !== this.sessionId) return false;
    if (this.input.changed && m.session_id !== this.sessionId) return false;
    if (echo === "ambiguous") {
      // A conflicting terminal can invalidate activity but cannot settle a decision or
      // advance the queue. Late stream frames must not renew the old running signal.
      if (m.type === "result" && !this.input.uncertainEnd) {
        this.input.uncertainEnd = true;
        this.observationChanged();
      }
      return false;
    }
    if (echo === "unknown") return this.acceptUncorrelated(m);
    if (!this.sessionId || m.session_id !== this.sessionId || this.interrupting) return true;
    // An echo can protect the pending decision across a session change. Activity
    // evidence additionally requires the original session to have stayed bound.
    const stableSession = !this.input.changed && this.input.session === this.sessionId;
    if (m.type === "result") {
      if (stableSession && m.subtype === "success" && m.is_error === false)
        this.confirmed("idle", this.sessionId === this.launchSession ? "attempt" : undefined);
    } else if (mainReply(m)) {
      this.input.acknowledged = true;
      if (stableSession) this.confirmed("running");
    }
    return true;
  }

  private acceptUncorrelated(m: Json): boolean {
    // The first reply can carry an ID even when later deltas and failures do not.
    // An untagged success must not clear an acknowledged input's pending decision.
    if (m.type !== "result" || this.interrupting) return true;
    if (m.is_error === true || (typeof m.subtype === "string" && m.subtype !== "success"))
      return true;
    return !this.input?.acknowledged || !this.requests.size;
  }

  private onResult(m: Json): void {
    if (this.interrupting) {
      this.interrupting = false;
      this.endTurn("ended");
      return;
    }
    if (m.is_error === true || (typeof m.subtype === "string" && m.subtype !== "success")) {
      const errors = Array.isArray(m.errors) ? m.errors.filter((x) => typeof x === "string") : [];
      const why =
        str(m.result) || errors.join("\n") || `Claude Code ended the turn (${String(m.subtype)}).`;
      const failure = vendorFailure(why);
      if (failure.failureCode === "not_logged_in") this.commands?.reset();
      this.endTurn("failed", failure);
      return;
    }
    this.endTurn("ended");
  }

  private cancelRequest(id: string | undefined) {
    const waiting = this.requests.size > 0;
    for (const [k, r] of this.requests) if (r.controlId === id) this.requests.delete(k);
    if (waiting && !this.requests.size) this.observationChanged();
  }

  private onControlRequest(controlId: string | undefined, request: Json | undefined): void {
    if (controlId === undefined) return;
    if (request?.subtype !== "can_use_tool") {
      this.write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: controlId,
          error: `Capybara does not handle ${String(request?.subtype)} requests.`,
        },
      });
      return;
    }
    const tool = str(request.tool_name) ?? "a tool";
    const input = obj(request.input) ?? {};
    const suggestions = Array.isArray(request.permission_suggestions)
      ? request.permission_suggestions
      : [];
    const requestId = safeId(`perm-${this.nonce}-${controlId}`, 128);
    this.trackRequest(this.requests, requestId, { controlId, input, suggestions });
    const reason = str(request.decision_reason);
    const what = summarize(input, 4000);
    this.emit({
      type: "request",
      purpose: "approval",
      requestId,
      ...(typeof input.command === "string" && { command: input.command }),
      ...(this.opts && { cwd: this.opts.cwd }),
      title: str(request.title) ?? `Allow ${tool}?`,
      detail: [str(request.description), reason, what]
        .filter((x) => x !== undefined && x !== "")
        .join("\n\n"),
      options: [
        { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
        ...(suggestions.length > 0
          ? [
              {
                id: "allow-session",
                decision: "allow-session" as const,
                label: { zh: "本会话内都允许", en: "Allow for this session" },
              },
            ]
          : []),
        { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
      ],
    });
  }
}

/** Arguments of a short Claude Code process that only answers control requests. */
const PROBE_ARGS = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--no-session-persistence",
];

/**
 * Starts Claude Code without a prompt, sends control requests and collects their responses (no
 * model call, no hooks, no MCP servers, nothing saved).
 */
export async function claudeControl(
  file: string,
  requests: Json[],
  opts: { env: Record<string, string | undefined>; cwd: string; timeoutMs: number },
): Promise<Json[]> {
  const proc = spawnAgent(file, PROBE_ARGS, { cwd: opts.cwd, env: opts.env });
  const stderr = tail(proc.stderr);
  const answers: (Json | undefined)[] = requests.map(() => undefined);
  try {
    return await withTimeout(
      new Promise<Json[]>((resolve, reject) => {
        readLines(proc.stdout, (line) => {
          let m: Json | undefined;
          try {
            m = obj(JSON.parse(line));
          } catch {
            return;
          }
          if (m === undefined) return;
          const r = obj(m.response);
          if (m.type !== "control_response" || r === undefined) return;
          const i = Number(/^probe-(\d+)$/.exec(str(r.request_id) ?? "")?.[1]);
          if (!Number.isInteger(i) || i < 0 || i >= answers.length) return;
          if (r.subtype !== "success") {
            reject(new Error(str(r.error) ?? "Claude Code refused the request."));
            return;
          }
          answers[i] = obj(r.response) ?? {};
          if (answers.every((a) => a !== undefined)) resolve(answers as Json[]);
        });
        proc.once("error", reject);
        proc.once("close", (code) =>
          reject(new Error(stderr() || `Claude Code exited (code ${code}) before it answered.`)),
        );
        requests.forEach((request, i) => {
          proc.stdin.write(
            `${JSON.stringify({ type: "control_request", request_id: `probe-${i}`, request })}\n`,
          );
        });
      }),
      opts.timeoutMs,
      "Claude Code did not answer within the time limit.",
    );
  } finally {
    proc.stdin.end();
    await killTree(proc, 1000);
  }
}

/** The models and effort levels the installed Claude Code offers (its `initialize` response). */
export function claudeModels(init: Json): { models: ChoiceOption[]; efforts: string[] } {
  const models: ChoiceOption[] = [];
  const efforts = new Set<string>();
  for (const raw of Array.isArray(init.models) ? init.models : []) {
    const m = obj(raw);
    const id = str(m?.value);
    if (m === undefined || id === undefined) continue;
    const model: ChoiceOption = { id, label: str(m.displayName) ?? id };
    if (Array.isArray(m.supportedEffortLevels)) {
      model.efforts = [
        ...new Set(
          m.supportedEffortLevels.filter((e): e is string => typeof e === "string" && e !== ""),
        ),
      ];
      for (const e of model.efforts) efforts.add(e);
    }
    models.push(model);
  }
  return { models, efforts: [...efforts] };
}

const CLAUDE_WINDOWS: [key: string, id: string, label: string][] = [
  ["five_hour", "5h", "5-hour limit"],
  ["seven_day", "weekly", "Weekly limit"],
  ["seven_day_opus", "weekly-opus", "Weekly limit (Opus)"],
  ["seven_day_sonnet", "weekly-sonnet", "Weekly limit (Sonnet)"],
];

/** Claude Code's plan limits from its `get_usage` (and `initialize` for the account). */
export function claudeUsageReport(init: Json, usage: Json): UsageReport {
  const limits = obj(usage.rate_limits);
  if (usage.rate_limits_available !== true || limits === undefined)
    return {
      unsupported: true,
      reason:
        "Claude Code reports no plan limits for this login (an API key or a cloud provider has none).",
    };
  const windows: UsageWindow[] = [];
  for (const [key, id, label] of CLAUDE_WINDOWS) {
    const w = obj(limits[key]);
    if (w === undefined || typeof w.utilization !== "number") continue;
    windows.push({
      id,
      label,
      usedPercent: percent(w.utilization),
      resetsAt: isoTime(w.resets_at),
    });
  }
  if (windows.length === 0)
    return { unsupported: true, reason: "Claude Code reported no usage windows for this login." };
  const account = obj(init.account);
  const plan = str(usage.subscription_type) ?? str(account?.subscriptionType);
  const email = str(account?.email);
  return {
    windows,
    ...(plan !== undefined && { plan }),
    ...(email !== undefined && { account: email }),
  };
}
