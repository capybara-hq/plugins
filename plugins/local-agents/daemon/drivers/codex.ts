// Codex, driven through `codex app-server` (verified against codex-cli 0.171.0-alpha.13.2 and the
// protocol types it generates with `codex app-server generate-ts`): JSON-RPC over stdio, one JSON
// object per line without a `jsonrpc` member. `initialize` + `initialized`, then `thread/start`
// or `thread/resume`, `turn/start`, `turn/steer` (0.177.4) and `turn/interrupt`. The server streams
// `item/agentMessage/delta`, `item/started`, `item/completed` and `turn/completed`, and asks for
// approvals with `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`.
// Usage: `account/rateLimits/read` and `account/read` (no model call).

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { safeId } from "../events.js";
import { vendorFailure } from "../failure.js";
import type {
  ChoiceOption,
  DriverEvent,
  DriverSink,
  DriverTurn,
  UsageReport,
  UsageWindow,
} from "../protocol.js";
import { BaseDriver, type DriverContext, errorText, LaunchError, newNonce } from "./base.js";
import { checkValue } from "./claude.js";
import {
  type Env,
  isoTime,
  JsonRpcPeer,
  killTree,
  ProcessExited,
  percent,
  RpcError,
  spawnAgent,
  spawned,
  summarize,
} from "./process.js";

const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };

const INIT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
const TURN_CONTROL_TIMEOUT_MS = 5_000;

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const DELTA_MAX_CHARS = 16 * 1024;

type Label = { zh: string; en: string };
const ALLOW: Label = { zh: "允许", en: "Allow" };
const ALLOW_SESSION: Label = { zh: "本会话内都允许", en: "Allow for this session" };
const DENY: Label = { zh: "拒绝并继续", en: "Deny and continue" };

/** One server request as the person sees it: each option carries the result it answers with. */
export interface CodexAsk {
  title: string;
  detail: string;
  options: {
    id: string;
    decision: import("@capybara-hq/plugin-sdk").AnswerDecision;
    label: Label;
    result: unknown;
  }[];
}

const join = (...parts: (string | undefined | null | false)[]): string =>
  parts.filter((x): x is string => typeof x === "string" && x !== "").join("\n\n");

/**
 * The server requests that are callbacks of the protocol, not decisions for a person: a tool
 * Capybara registers (none), a ChatGPT token Capybara holds (none), an attestation it signs
 * (none). They are refused; every other request goes to the person.
 */
const NOT_FOR_A_PERSON = new Set([
  "item/tool/call",
  "account/chatgptAuthTokens/refresh",
  "attestation/generate",
]);

/**
 * What the person is asked for a Codex server request (codex-cli 0.171 `ServerRequest`), or
 * undefined for a protocol callback. A request kind this table does not know is still shown, with
 * allow / deny answered as `decision: accept | decline`.
 */
export function codexAsk(method: string, params: Json): CodexAsk | undefined {
  if (NOT_FOR_A_PERSON.has(method)) return undefined;
  const reason = str(params.reason);
  switch (method) {
    case "item/commandExecution/requestApproval":
      return {
        title: "Allow this command?",
        detail: join(reason, str(params.command), str(params.cwd) && `in ${str(params.cwd)}`),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "accept" },
          },
          {
            id: "accept-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { decision: "acceptForSession" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: "decline" },
          },
          {
            id: "abort",
            decision: "cancel",
            label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
            result: { decision: "cancel" },
          },
        ],
      };
    case "item/fileChange/requestApproval":
      return {
        title: "Allow these file changes?",
        detail: join(
          reason,
          str(params.grantRoot) && `write access under ${str(params.grantRoot)}`,
        ),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "accept" },
          },
          {
            id: "accept-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { decision: "acceptForSession" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: "decline" },
          },
          {
            id: "abort",
            decision: "cancel",
            label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
            result: { decision: "cancel" },
          },
        ],
      };
    case "item/permissions/requestApproval": {
      // grant exactly what was asked (its non-null parts), for the turn or the session
      const asked = obj(params.permissions) ?? {};
      const granted = Object.fromEntries(Object.entries(asked).filter(([, v]) => v != null));
      return {
        title: "Allow these extra permissions?",
        detail: join(reason, summarize(granted, 4000), str(params.cwd) && `in ${str(params.cwd)}`),
        options: [
          {
            id: "grant-turn",
            decision: "allow" as const,
            label: ALLOW,
            result: { permissions: granted, scope: "turn" },
          },
          {
            id: "grant-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { permissions: granted, scope: "session" },
          },
          {
            id: "deny",
            decision: "deny" as const,
            label: DENY,
            result: { permissions: {}, scope: "turn" },
          },
        ],
      };
    }
    case "execCommandApproval":
    case "applyPatchApproval":
      return {
        title:
          method === "execCommandApproval" ? "Allow this command?" : "Allow these file changes?",
        detail: join(
          reason,
          Array.isArray(params.command) ? params.command.join(" ") : undefined,
          params.fileChanges !== undefined
            ? Object.keys(obj(params.fileChanges) ?? {}).join("\n")
            : undefined,
        ),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "approved" },
          },
          {
            id: "accept-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { decision: "approved_for_session" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: { denied: { rejection: "The person denied this request." } } },
          },
          {
            id: "abort",
            decision: "cancel",
            label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
            result: { decision: "abort" },
          },
        ],
      };
    case "item/tool/requestUserInput": {
      // buttons answer one question with options; the others stay unanswered
      const questions = (Array.isArray(params.questions) ? params.questions : [])
        .map(obj)
        .filter((q): q is Json => q !== undefined);
      const q = questions.find((x) => Array.isArray(x.options) && x.options.length > 0);
      const qid = str(q?.id) ?? "";
      const choices = (Array.isArray(q?.options) ? q.options : [])
        .map((o) => str(obj(o)?.label))
        .filter((l): l is string => l !== undefined)
        .slice(0, 7);
      return {
        title: str(q?.header) ?? "Codex asks a question",
        detail: join(...questions.map((x) => str(x.question))),
        options: [
          ...choices.map((label, i) => ({
            id: `choice-${i}`,
            decision: "choice" as const,
            label: { zh: label, en: label },
            result: { answers: { [qid]: { answers: [label] } } },
          })),
          {
            id: "skip",
            decision: "choice" as const,
            label: { zh: "不回答", en: "Skip" },
            result: { answers: {} },
          },
        ],
      };
    }
    case "mcpServer/elicitation/request": {
      const url = params.mode === "url" ? str(params.url) : undefined;
      return {
        title: `${str(params.serverName) ?? "An MCP server"} asks for input`,
        detail: join(str(params.message), url),
        options: [
          // a form cannot be filled with buttons: only a URL step can be confirmed as done
          ...(url !== undefined
            ? [
                {
                  id: "accept",
                  decision: "allow" as const,
                  label: { zh: "已完成", en: "Done" },
                  result: { action: "accept", content: null, _meta: null },
                },
              ]
            : []),
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { action: "decline", content: null, _meta: null },
          },
          {
            id: "cancel",
            decision: "cancel" as const,
            label: { zh: "取消", en: "Cancel" },
            result: { action: "cancel", content: null, _meta: null },
          },
        ],
      };
    }
    default:
      return {
        title: `Codex asks: ${method}`,
        detail: summarize(params, 4000),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "accept" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: "decline" },
          },
        ],
      };
  }
}

/** Starts `codex app-server` and initializes it. */
async function openAppServer(
  file: string,
  opts: { cwd: string; env: Env },
  handlers: Omit<ConstructorParameters<typeof JsonRpcPeer>[1], "jsonrpc">,
  timeoutMs: number,
  onSpawn?: (proc: ChildProcessWithoutNullStreams) => void,
): Promise<{ proc: ChildProcessWithoutNullStreams; peer: JsonRpcPeer }> {
  const proc = spawnAgent(file, ["app-server"], opts, onSpawn);
  try {
    await spawned(proc);
  } catch (e) {
    throw new LaunchError(
      `Codex could not start: ${errorText(e)}`,
      (e as NodeJS.ErrnoException).code === "ENOENT" ? "not_installed" : "start_failed",
    );
  }
  const peer = new JsonRpcPeer(proc, { jsonrpc: false, ...handlers });
  try {
    await peer.request("initialize", { clientInfo: CLIENT_INFO, capabilities: null }, timeoutMs);
  } catch (e) {
    await killTree(proc, 1000);
    if (e instanceof RpcError || e instanceof ProcessExited)
      throw vendorFailure(
        e.message,
        e instanceof ProcessExited ? "process_exited" : "start_failed",
      );
    throw new Error(`Codex did not start its app server: ${errorText(e)}`);
  }
  peer.notify("initialized");
  return { proc, peer };
}

function itemActivity(item: Json): { title: string; detail?: string } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const command = str(item.command) ?? "";
      return { title: `Run: ${command.slice(0, 120)}`, detail: command };
    }
    case "fileChange": {
      const paths = (Array.isArray(item.changes) ? item.changes : [])
        .map((c) => str(obj(c)?.path))
        .filter((p): p is string => p !== undefined);
      return {
        title: `Edit: ${paths.join(", ").slice(0, 120) || "files"}`,
        detail: paths.join("\n"),
      };
    }
    case "mcpToolCall":
      return {
        title: `${str(item.server) ?? "mcp"}.${str(item.tool) ?? "tool"}`,
        detail: summarize(item.arguments, 4000),
      };
    case "dynamicToolCall":
      return { title: str(item.tool) ?? "Tool", detail: summarize(item.arguments, 4000) };
    case "webSearch":
      return { title: "Web search", detail: summarize(item, 1000) };
    default:
      return undefined;
  }
}

function itemStatus(item: Json): "done" | "failed" {
  if (item.type === "commandExecution")
    return item.status === "completed" && (item.exitCode === 0 || item.exitCode == null)
      ? "done"
      : "failed";
  return item.status === "failed" || item.status === "declined" ? "failed" : "done";
}

function completedDetail(item: Json): string | undefined {
  if (item.type === "commandExecution") return str(item.aggregatedOutput) ?? undefined;
  if (item.type === "fileChange")
    return (Array.isArray(item.changes) ? item.changes : [])
      .map((c) => `${str(obj(c)?.path) ?? ""}\n${str(obj(c)?.diff) ?? ""}`)
      .join("\n");
  if (item.type === "mcpToolCall") return summarize(item.result ?? item.error, 4000);
  return undefined;
}

type Terminal = Extract<DriverEvent, { type: "turn" }>;
interface CodexTurn {
  id?: string;
  steered: string[];
  terminal?: Terminal;
}

export class CodexDriver extends BaseDriver {
  private peer: JsonRpcPeer | undefined;
  private active: CodexTurn | undefined;
  private readonly requests = new Map<
    string,
    { rpcId: number | string; peer: JsonRpcPeer; results: Map<string, unknown> }
  >();
  private readonly partial = new Map<string, string>();
  private readonly titles = new Map<string, string>();
  private lastError: string | undefined;

  constructor(ctx: DriverContext, sink: DriverSink) {
    super("codex", ctx, sink);
  }

  protected async reattach(): Promise<boolean> {
    await this.launch();
    return true;
  }

  protected async beginTurn(text: string): Promise<void> {
    const peer = this.peer ?? (await this.launch());
    this.checkDelivery();
    this.lastError = undefined;
    const effort = this.opts?.effort;
    const model = this.opts?.model;
    const active: CodexTurn = { steered: [] };
    this.active = active;
    const r = await peer.request<Json>(
      "turn/start",
      {
        threadId: this.sessionId,
        input: [{ type: "text", text, text_elements: [] }],
        ...(effort !== undefined && { effort: checkValue("effort", effort) }),
        ...(model !== undefined && { model: checkValue("model", model) }),
      },
      this.ms(REQUEST_TIMEOUT_MS),
    );
    // A completion can arrive in the same stdout chunk as the start response.
    const id = str(obj(obj(r)?.turn)?.id);
    if (id) active.id = id;
  }

  override async send(text: string, interrupt: boolean, turn?: DriverTurn): Promise<void> {
    const active = this.active;
    const peer = this.peer;
    if (interrupt || !this.busy || !turn?.checkSteer || !peer || !active?.id)
      return super.send(text, interrupt, turn);

    const epoch = this.epoch;
    turn.checkSteer();
    this.checkRunningBinary();
    let result: unknown;
    try {
      result = await peer.request(
        "turn/steer",
        {
          threadId: this.sessionId,
          expectedTurnId: active.id,
          input: [{ type: "text", text, text_elements: [] }],
        },
        this.ms(TURN_CONTROL_TIMEOUT_MS),
      );
    } catch (error) {
      // Only an explicit refusal establishes non-delivery. The turn may already
      // have ended, in which case the usual send path starts the next one.
      if (!(error instanceof RpcError) || epoch !== this.epoch || peer !== this.peer) throw error;
      return super.send(text, false, turn);
    }
    if (obj(result)?.turnId !== active.id) throw Error("Codex did not confirm the steered turn.");
    if (this.epoch !== epoch) return;
    // Completion may precede the acknowledgement. Always use the captured
    // turn, never a successor that happens to be running when the RPC settles.
    if (active.terminal) super.reportTurn(active.terminal, turn.messageId);
    else active.steered.push(turn.messageId);
  }

  protected override reportTurn(event: Terminal): void {
    super.reportTurn(event);
    const active = this.active;
    if (!active) return;
    active.terminal = event;
    for (const id of active.steered) super.reportTurn(event, id);
  }

  protected async cancelTurn(): Promise<void> {
    const turnId = this.active?.id;
    if (this.peer === undefined || turnId === undefined) return;
    await this.peer.request(
      "turn/interrupt",
      { threadId: this.sessionId, turnId },
      // the base driver waits for the turn's end (and kills the process) after this
      this.ms(TURN_CONTROL_TIMEOUT_MS),
    );
  }

  protected onProcessGone(): void {
    this.peer = undefined;
    this.requests.clear();
    this.partial.clear();
    this.titles.clear();
  }

  protected onTurnEnded(): void {
    this.requests.clear();
    this.partial.clear();
    this.titles.clear();
    this.active = undefined;
  }

  async answer(requestId: string, optionId: string): Promise<boolean> {
    const r = this.requests.get(requestId);
    if (r === undefined) return false; // answered already, or its turn is over
    if (!r.results.has(optionId)) throw new Error(`Unknown option "${optionId}".`);
    this.requests.delete(requestId);
    r.peer.respond(r.rpcId, r.results.get(optionId));
    return true;
  }

  /** An item's event id: the process's nonce first (item ids may repeat across processes). */
  private itemId(raw: unknown): string | undefined {
    const id = str(raw);
    return id === undefined ? undefined : safeId(`${this.nonce}-${id}`, 128);
  }

  private async launch(): Promise<JsonRpcPeer> {
    const opts = this.opts;
    if (opts === undefined) throw new Error("This conversation has not started.");
    const file = this.binary();
    const policy = this.admittedMode().native.settings;
    if (!policy) throw Error("Missing Codex settings.");
    const original = await this.checkDedicatedVersion(file);
    this.claimLaunch(original);
    const epoch = this.epoch;
    this.nonce = newNonce();
    // a process that dies while it is opened fails the open, not the turn
    let opened = false;
    const { proc, peer } = await openAppServer(
      original.file,
      { cwd: opts.cwd, env: this.ctx.env },
      {
        onNotification: (method, params) => this.onNotification(method, params, epoch),
        onRequest: (id, method, params, peer) => this.onRequest(peer, id, method, params, epoch),
        onClose: (why) => {
          if (opened) this.processExited(epoch, why);
        },
      },
      this.ms(INIT_TIMEOUT_MS),
      (proc) => {
        this.recordLaunch(proc);
      },
    );
    const settings = {
      cwd: opts.cwd,
      ...(opts.model !== undefined && { model: checkValue("model", opts.model) }),
      ...policy,
    };
    try {
      const account = await peer
        .request<Json>("account/read", {}, this.ms(INIT_TIMEOUT_MS))
        .catch(() => undefined);
      await this.keepIfCurrent(epoch, proc);
      if (codexLogin(account) === false)
        throw new LaunchError(
          "Codex is not logged in. Run `codex login` on this computer.",
          "not_logged_in",
        );
      if (this.sessionId !== undefined) {
        await peer.request(
          "thread/resume",
          { threadId: this.sessionId, ...settings, excludeTurns: true },
          this.ms(REQUEST_TIMEOUT_MS),
        );
      } else {
        const r = await peer.request<Json>("thread/start", settings, this.ms(REQUEST_TIMEOUT_MS));
        const id = str(obj(r.thread)?.id);
        if (id === undefined) throw new Error("Codex started no thread.");
        this.sessionId = id;
        this.emit({ type: "session", sessionId: id }, epoch);
      }
    } catch (e) {
      await killTree(proc, 1000);
      if (e instanceof LaunchError) throw e;
      if (e instanceof ProcessExited) throw vendorFailure(e.message, "process_exited");
      if (e instanceof RpcError) {
        const failure = vendorFailure(e.message, this.sessionId ? "resume_failed" : "start_failed");
        if (failure.failureCode !== "resume_failed") throw failure;
      }
      throw new Error(`Codex could not open the conversation: ${errorText(e)}`);
    }
    await this.keepIfCurrent(epoch, proc);
    opened = true;
    this.proc = proc;
    this.peer = peer;
    return peer;
  }

  private onNotification(method: string, params: Json, epoch: number): void {
    if (epoch !== this.epoch) return;
    switch (method) {
      case "item/agentMessage/delta": {
        const id = this.itemId(params.itemId);
        if (id === undefined) return;
        const before = this.partial.get(id) ?? "";
        if (before.length > DELTA_MAX_CHARS) return;
        const text = before + (str(params.delta) ?? "");
        this.partial.set(id, text);
        if (text.length <= DELTA_MAX_CHARS) this.emit({ type: "delta", messageId: id, text });
        return;
      }
      case "item/started": {
        const item = obj(params.item);
        const id = this.itemId(item?.id);
        const a = item === undefined ? undefined : itemActivity(item);
        if (id === undefined || a === undefined) return;
        this.titles.set(id, a.title);
        this.emit({
          type: "activity",
          activityId: id,
          title: a.title,
          ...(a.detail !== undefined && { detail: a.detail }),
          status: "running",
        });
        return;
      }
      case "item/completed": {
        const item = obj(params.item);
        const id = this.itemId(item?.id);
        if (item === undefined || id === undefined) return;
        if (item.type === "agentMessage") {
          this.partial.delete(id);
          const text = str(item.text) ?? "";
          if (text.trim() !== "") this.emit({ type: "message", messageId: id, text });
          return;
        }
        const a = itemActivity(item);
        if (a === undefined) return;
        const title = this.titles.get(id) ?? a.title;
        this.titles.delete(id);
        const detail = completedDetail(item) ?? a.detail;
        this.emit({
          type: "activity",
          activityId: id,
          title,
          ...(detail !== undefined && { detail }),
          status: itemStatus(item),
        });
        return;
      }
      case "error": {
        if (params.willRetry === true) return;
        this.lastError = str(obj(params.error)?.message) ?? this.lastError;
        return;
      }
      case "turn/completed": {
        const turn = obj(params.turn);
        if (this.active?.id && turn?.id !== this.active.id) return;
        const status = str(turn?.status);
        if (status === "failed") {
          const why = str(obj(turn?.error)?.message) ?? this.lastError ?? "Codex failed the turn.";
          this.endTurn("failed", vendorFailure(why), epoch);
        } else this.endTurn("ended", undefined, epoch);
        return;
      }
      default:
    }
  }

  private onRequest(
    peer: JsonRpcPeer,
    id: number | string,
    method: string,
    params: Json,
    epoch: number,
  ): void {
    if (epoch !== this.epoch) {
      peer.respondError(id, -32000, "The conversation moved on.");
      return;
    }
    const ask = codexAsk(method, params);
    if (ask === undefined) {
      peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
      return;
    }
    const requestId = safeId(`a${this.nonce}-${String(id)}`, 128);
    this.requests.set(requestId, {
      rpcId: id,
      peer,
      results: new Map(ask.options.map((o) => [o.id, o.result])),
    });
    this.emit({
      type: "request",
      requestId,
      title: ask.title,
      detail: ask.detail,
      ...(typeof params.command === "string"
        ? { command: params.command }
        : Array.isArray(params.command)
          ? { command: params.command.join(" ") }
          : {}),
      ...(typeof params.cwd === "string"
        ? { cwd: params.cwd }
        : this.opts
          ? { cwd: this.opts.cwd }
          : {}),
      options: ask.options.map(({ id, label, decision }) => ({ id, label, decision })),
    });
  }
}

/** Runs `fn` against a short-lived app server (no thread, no model call). */
async function withAppServer<T>(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
  fn: (peer: JsonRpcPeer) => Promise<T>,
): Promise<T> {
  const { proc, peer } = await openAppServer(
    file,
    { cwd: opts.cwd, env: opts.env },
    {
      onNotification: () => undefined,
      onRequest: (id, method, _params, peer) =>
        peer.respondError(id, -32601, `Capybara does not handle ${method}.`),
      onClose: () => undefined,
    },
    opts.timeoutMs,
  );
  try {
    return await fn(peer);
  } finally {
    proc.stdin.end();
    await killTree(proc, 1000);
  }
}

/** A missing field is inconclusive. Custom providers need no OpenAI account. */
function codexLogin(account: Json | undefined): boolean | null {
  if (obj(account?.account)) return true;
  if (account?.account !== null || typeof account.requiresOpenaiAuth !== "boolean") return null;
  return !account.requiresOpenaiAuth;
}

/** Codex's login, models and effort levels. */
export async function codexProbe(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<{ loggedIn: boolean | null; models: ChoiceOption[]; efforts: string[] }> {
  return withAppServer(file, opts, async (peer) => {
    const [account, list] = await Promise.all([
      peer.request<Json>("account/read", {}, opts.timeoutMs).catch(() => undefined),
      peer.request<Json>("model/list", { limit: 100 }, opts.timeoutMs).catch(() => undefined),
    ]);
    const loggedIn = codexLogin(account);
    const models: ChoiceOption[] = [];
    const efforts = new Set<string>();
    for (const raw of Array.isArray(list?.data) ? list.data : []) {
      const m = obj(raw);
      const id = str(m?.model) ?? str(m?.id);
      if (m === undefined || id === undefined || m.hidden === true) continue;
      const model: ChoiceOption = { id, label: str(m.displayName) ?? id };
      if (Array.isArray(m.supportedReasoningEfforts)) {
        const levels = new Set<string>();
        for (const e of m.supportedReasoningEfforts) {
          const effort = str(obj(e)?.reasoningEffort);
          if (effort) levels.add(effort);
        }
        model.efforts = [...levels];
        for (const effort of levels) efforts.add(effort);
      }
      models.push(model);
    }
    return { loggedIn, models, efforts: [...efforts] };
  });
}

function windowName(mins: number | null): { id: string; label: string } {
  if (mins === 300) return { id: "5h", label: "5-hour limit" };
  if (mins === 10080) return { id: "weekly", label: "Weekly limit" };
  if (mins === null || mins <= 0) return { id: "limit", label: "Limit" };
  if (mins % 1440 === 0) return { id: `${mins / 1440}d`, label: `${mins / 1440}-day limit` };
  if (mins % 60 === 0) return { id: `${mins / 60}h`, label: `${mins / 60}-hour limit` };
  return { id: `${mins}m`, label: `${mins}-minute limit` };
}

/** Codex's rate limits as its app server reports them (`account/rateLimits/read`). */
export function codexUsageReport(account: Json | undefined, limits: Json): UsageReport {
  const byId = obj(limits.rateLimitsByLimitId);
  const snapshots = (
    byId !== undefined && Object.keys(byId).length > 0 ? Object.values(byId) : [limits.rateLimits]
  )
    .map(obj)
    .filter((s): s is Json => s !== undefined);
  const windows: UsageWindow[] = [];
  let plan: string | undefined;
  for (const s of snapshots) {
    plan ??= str(s.planType);
    const limitId = str(s.limitId);
    const scoped = limitId !== undefined && limitId !== "codex";
    for (const key of ["primary", "secondary"]) {
      const w = obj(s[key]);
      if (w === undefined || typeof w.usedPercent !== "number") continue;
      const name = windowName(
        typeof w.windowDurationMins === "number" ? w.windowDurationMins : null,
      );
      windows.push({
        id: scoped ? `${limitId}-${name.id}` : name.id,
        label: scoped ? `${name.label} (${str(s.limitName) ?? limitId})` : name.label,
        usedPercent: percent(w.usedPercent),
        resetsAt: isoTime(w.resetsAt),
      });
    }
  }
  if (windows.length === 0)
    return { unsupported: true, reason: "Codex reported no usage limits for this login." };
  const acc = obj(account?.account);
  plan ??= str(acc?.planType);
  const email = str(acc?.email);
  return {
    windows,
    ...(plan !== undefined && { plan }),
    ...(email !== undefined && { account: email }),
  };
}

/** Codex's usage limits, read from a short-lived app server. */
export async function codexUsage(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<UsageReport> {
  return withAppServer(file, opts, async (peer) => {
    const account = await peer.request<Json>("account/read", {}, opts.timeoutMs);
    if (codexLogin(account) === false)
      return {
        unsupported: true,
        reason: "Codex is not logged in. Run `codex login` on this computer.",
      };
    try {
      return codexUsageReport(
        account,
        await peer.request<Json>("account/rateLimits/read", undefined, opts.timeoutMs),
      );
    } catch (e) {
      return { unsupported: true, reason: `Codex reported no usage limits: ${errorText(e)}` };
    }
  });
}
