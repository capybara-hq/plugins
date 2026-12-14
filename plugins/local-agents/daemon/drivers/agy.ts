// Antigravity, driven as an Agent Client Protocol client of `agy acp` (verified against agy
// 1.5.20): JSON-RPC 2.0 over stdio, one JSON object per line. `initialize`, then `session/new`,
// or `session/resume` (no history replay) / `session/load` to pick a session up, `session/set_mode`
// and `session/set_model`, `session/prompt` per message (answered when the turn ends), the
// `session/cancel` notification to interrupt. The agent streams `session/update` notifications
// and asks with `session/request_permission`. The yolo mode is `agy acp
// --dangerously-skip-permissions`. Usage: `agy -p /usage --output-format json` (no model call,
// 4–8 s); models (with the thinking level in the id): `agy models`.

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { safeId } from "../events.js";
import type { ChoiceOption, DriverSink, UsageReport, UsageWindow } from "../protocol.js";
import { BaseDriver, type DriverContext, errorText, newNonce } from "./base.js";
import { checkValue } from "./claude.js";
import {
  type Env,
  isoTime,
  JsonRpcPeer,
  killTree,
  percent,
  RpcError,
  runCommand,
  spawnAgent,
  spawned,
  summarize,
} from "./process.js";

export const AGY_MIN_VERSION = "1.5";

/** Antigravity's session modes; `yolo` starts the agent with every prompt skipped. */
export const AGY_MODES: ChoiceOption[] = [
  { id: "default", label: "Ask before acting" },
  { id: "accept-edits", label: "Accept edits" },
  { id: "auto", label: "Auto (edits and sandboxed commands run without asking)" },
  { id: "plan", label: "Plan only" },
  { id: "yolo", label: "Skip every permission prompt (yolo)" },
];

const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };
const INIT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** A turn that runs longer than this is given up. */
const TURN_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const DELTA_MAX_CHARS = 16 * 1024;

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const KIND_LABELS: Record<string, { zh: string; en: string }> = {
  allow_once: { zh: "允许", en: "Allow" },
  allow_always: { zh: "始终允许", en: "Always allow" },
  reject_once: { zh: "拒绝", en: "Deny" },
  reject_always: { zh: "始终拒绝", en: "Always deny" },
};

interface OpenRequest {
  rpcId: number | string;
  peer: JsonRpcPeer;
  /** Our option id (safe for the event) → the agent's. */
  options: Map<string, string>;
}

/** The text of an ACP tool call's `content` list (text blocks and diff paths). */
function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      const c = obj(raw);
      if (c?.type === "content") return str(obj(c.content)?.text) ?? "";
      if (c?.type === "diff")
        return `${str(c.path) ?? ""}\n${str(c.newText)?.slice(0, 2000) ?? ""}`;
      return "";
    })
    .filter((t) => t !== "")
    .join("\n");
}

const activityStatus = (s: unknown): "running" | "done" | "failed" =>
  s === "completed" ? "done" : s === "failed" ? "failed" : "running";

export class AgyDriver extends BaseDriver {
  private peer: JsonRpcPeer | undefined;
  private readonly requests = new Map<string, OpenRequest>();
  private readonly titles = new Map<string, string>();
  /** Replayed history while `session/load` runs is not this conversation's news. */
  private loading = false;
  private message: { id: string; text: string } | undefined;
  private messageSeq = 0;

  constructor(ctx: DriverContext, sink: DriverSink) {
    super("agy", ctx, sink);
  }

  protected async reattach(): Promise<boolean> {
    await this.launch();
    return true;
  }

  protected async beginTurn(text: string): Promise<void> {
    const peer = this.peer ?? (await this.launch());
    this.checkDelivery();
    const epoch = this.epoch;
    peer
      .request<Json>(
        "session/prompt",
        { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
        this.ms(TURN_TIMEOUT_MS),
      )
      .then(
        (r) => {
          if (epoch !== this.epoch) return;
          this.flushMessage();
          if (obj(r)?.stopReason === "refusal")
            this.endTurn("failed", "Antigravity refused this request.", epoch);
          else this.endTurn("ended", undefined, epoch);
        },
        (e: unknown) => {
          if (epoch !== this.epoch) return;
          this.flushMessage();
          this.endTurn("failed", errorText(e), epoch);
        },
      );
  }

  protected async cancelTurn(): Promise<void> {
    if (this.peer === undefined) return;
    // open permission requests are answered as cancelled, as ACP asks of a client that cancels
    for (const r of this.requests.values())
      r.peer.respond(r.rpcId, { outcome: { outcome: "cancelled" } });
    this.requests.clear();
    this.peer.notify("session/cancel", { sessionId: this.sessionId });
  }

  protected onProcessGone(): void {
    this.peer = undefined;
    this.requests.clear();
    this.titles.clear();
    this.message = undefined;
  }

  protected onTurnEnded(): void {
    this.requests.clear();
    this.titles.clear();
    this.message = undefined;
  }

  async answer(requestId: string, optionId: string): Promise<boolean> {
    const r = this.requests.get(requestId);
    if (r === undefined) return false; // answered already, or its turn is over
    const agentOption = r.options.get(optionId);
    if (agentOption === undefined) throw new Error(`Unknown option "${optionId}".`);
    this.requests.delete(requestId);
    r.peer.respond(r.rpcId, { outcome: { outcome: "selected", optionId: agentOption } });
    return true;
  }

  private async launch(): Promise<JsonRpcPeer> {
    const opts = this.opts;
    if (opts === undefined) throw new Error("This conversation has not started.");
    if (opts.mode !== undefined && !AGY_MODES.some((m) => m.id === opts.mode))
      throw new Error(`Antigravity has no mode "${opts.mode}".`);
    const file = this.binary();
    this.claimLaunch();
    const epoch = this.epoch;
    this.nonce = newNonce();
    const args = ["acp", ...(opts.mode === "yolo" ? ["--dangerously-skip-permissions"] : [])];
    const proc: ChildProcessWithoutNullStreams = spawnAgent(
      file,
      args,
      {
        cwd: opts.cwd,
        env: this.ctx.env,
      },
      (child) => this.recordLaunch(child),
    );
    try {
      await spawned(proc);
    } catch (e) {
      throw new Error(`Antigravity could not start: ${errorText(e)}`);
    }
    let opened = false;
    const peer = new JsonRpcPeer(proc, {
      jsonrpc: true,
      onNotification: (method, params) => this.onNotification(method, params, epoch),
      onRequest: (id, method, params, p) => this.onRequest(p, id, method, params, epoch),
      onClose: (why) => {
        if (opened) this.processExited(epoch, why);
      },
    });
    const call = <T = Json>(method: string, params: unknown, ms = REQUEST_TIMEOUT_MS) =>
      peer.request<T>(method, params, this.ms(ms));
    try {
      const init = await call<Json>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: CLIENT_INFO,
        },
        INIT_TIMEOUT_MS,
      );
      const caps = obj(init.agentCapabilities);
      const sessionArgs = { cwd: opts.cwd, mcpServers: [] };
      let opened: unknown;
      if (this.sessionId !== undefined) {
        if (obj(obj(caps?.sessionCapabilities)?.resume) !== undefined)
          opened = await call("session/resume", { sessionId: this.sessionId, ...sessionArgs });
        else if (caps?.loadSession === true) {
          this.loading = true;
          try {
            opened = await call("session/load", { sessionId: this.sessionId, ...sessionArgs });
          } finally {
            this.loading = false;
          }
        } else throw new Error("this version cannot pick a session up again.");
      } else {
        opened = await call<Json>("session/new", sessionArgs);
        const id = str(obj(opened)?.sessionId);
        if (id === undefined) throw new Error("it started no session.");
        this.sessionId = id;
        this.emit({ type: "session", sessionId: id }, epoch);
      }
      if (opts.mode !== undefined && opts.mode !== "yolo") {
        const modeId = pickMode(opts.mode, obj(obj(opened)?.modes));
        if (modeId !== undefined)
          await call("session/set_mode", { sessionId: this.sessionId, modeId });
      }
      if (opts.model !== undefined)
        await call("session/set_model", {
          sessionId: this.sessionId,
          modelId: checkValue("model", opts.model),
        });
    } catch (e) {
      await killTree(proc, 1000);
      const why = e instanceof RpcError || e instanceof Error ? e.message : String(e);
      throw new Error(`Antigravity could not open the conversation: ${why}`);
    }
    await this.keepIfCurrent(epoch, proc);
    opened = true;
    this.proc = proc;
    this.peer = peer;
    return peer;
  }

  /** A tool call's event id: the process's nonce first (ids may repeat across processes). */
  private toolId(raw: unknown): string | undefined {
    const id = str(raw);
    return id === undefined ? undefined : safeId(`${this.nonce}-${id}`, 128);
  }

  private flushMessage(): void {
    const m = this.message;
    this.message = undefined;
    if (m !== undefined && m.text.trim() !== "")
      this.emit({ type: "message", messageId: m.id, text: m.text });
  }

  private onNotification(method: string, params: Json, epoch: number): void {
    if (epoch !== this.epoch || method !== "session/update" || this.loading) return;
    if (params.sessionId !== this.sessionId) return;
    const u = obj(params.update);
    switch (u?.sessionUpdate) {
      case "agent_message_chunk": {
        const content = obj(u.content);
        if (content?.type !== "text") return;
        if (this.message === undefined) {
          this.messageSeq += 1;
          this.message = { id: `${this.nonce}-m${this.messageSeq}`, text: "" };
        }
        this.message.text += str(content.text) ?? "";
        if (this.message.text.length <= DELTA_MAX_CHARS)
          this.emit({ type: "delta", messageId: this.message.id, text: this.message.text });
        return;
      }
      case "tool_call": {
        this.flushMessage();
        const id = this.toolId(u.toolCallId);
        if (id === undefined) return;
        const title = str(u.title) ?? str(u.kind) ?? "Tool";
        this.titles.set(id, title);
        const detail = summarize(u.rawInput, 4000) || toolContentText(u.content);
        this.emit({
          type: "activity",
          activityId: id,
          title,
          ...(detail !== "" && { detail }),
          status: activityStatus(u.status),
        });
        return;
      }
      case "tool_call_update": {
        const id = this.toolId(u.toolCallId);
        const status = activityStatus(u.status);
        if (id === undefined || status === "running") return;
        const title = str(u.title) ?? this.titles.get(id) ?? "Tool";
        this.titles.delete(id);
        const detail = toolContentText(u.content);
        this.emit({
          type: "activity",
          activityId: id,
          title,
          ...(detail !== "" && { detail }),
          status,
        });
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
    if (method !== "session/request_permission" || epoch !== this.epoch) {
      peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
      return;
    }
    this.flushMessage();
    const options = new Map<string, string>();
    const shown: {
      id: string;
      decision: import("@capybara-hq/plugin-sdk").AnswerDecision;
      label: { zh: string; en: string };
    }[] = [];
    for (const raw of Array.isArray(params.options) ? params.options : []) {
      const o = obj(raw);
      const agentId = str(o?.optionId);
      if (o === undefined || agentId === undefined) continue;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) continue;
      if (
        o.kind !== "allow_once" &&
        o.kind !== "allow_always" &&
        o.kind !== "reject_once" &&
        o.kind !== "reject_always"
      )
        continue;
      const ours = agentId;
      if (options.has(ours)) {
        peer.respond(id, { outcome: { outcome: "cancelled" } });
        return;
      }
      options.set(ours, agentId);
      const name = str(o.name) ?? agentId;
      shown.push({
        id: ours,
        decision:
          o.kind === "reject_once" || o.kind === "reject_always"
            ? "deny"
            : o.kind === "allow_always"
              ? "allow-session"
              : "allow",
        label: { zh: KIND_LABELS[str(o.kind) ?? ""]?.zh ?? name, en: name },
      });
    }
    if (shown.length === 0) {
      peer.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const requestId = safeId(`p${this.nonce}-${String(id)}`, 128);
    this.requests.set(requestId, { rpcId: id, peer, options });
    const call = obj(params.toolCall);
    const command = str(obj(call?.rawInput)?.command);
    this.emit({
      ...(command && { command }),
      type: "request",
      requestId,
      ...(this.opts && { cwd: this.opts.cwd }),
      title: str(call?.title) ?? "Allow this action?",
      detail: summarize(call?.rawInput, 4000) || toolContentText(call?.content),
      options: shown,
    });
  }
}

/**
 * The mode id to set, checked against the modes the session advertises (`modes.availableModes`):
 * undefined when the session is in it already; an error naming the offered modes when it is not
 * offered. A session that advertises no modes is asked explicitly.
 */
export function pickMode(mode: string, modes: Json | undefined): string | undefined {
  const offered = (Array.isArray(modes?.availableModes) ? modes.availableModes : [])
    .map((m) => str(obj(m)?.id))
    .filter((m): m is string => m !== undefined);
  if (str(modes?.currentModeId) === mode) return undefined;
  if (offered.length === 0) return mode;
  if (!offered.includes(mode))
    throw new Error(
      `this session does not offer the mode "${mode}" (it offers ${offered.join(", ")}).`,
    );
  return mode;
}

const AUTH_RE = /authentication required|not logged in|please (sign|log) ?in|login required/i;

/** Antigravity's models (each with its thinking level) and whether it is logged in. */
export async function agyProbe(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<{ loggedIn: boolean | null; models: ChoiceOption[]; reason?: string }> {
  const r = await runCommand(file, ["models"], opts);
  const models: ChoiceOption[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._:-]*)\t+(.+)$/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) models.push({ id: m[1], label: m[2].trim() });
  }
  if (r.code === 0 && models.length > 0) return { loggedIn: true, models };
  const text = `${r.stdout}\n${r.stderr}`.trim();
  if (AUTH_RE.test(text)) return { loggedIn: false, models, reason: text.slice(0, 500) };
  return {
    loggedIn: null,
    models,
    reason: r.timedOut
      ? "`agy models` did not answer in time."
      : text.slice(0, 500) || r.error || "",
  };
}

const WINDOW_LABELS: Record<string, string> = { "5h": "5-hour limit", weekly: "Weekly limit" };

/** The windows of `agy -p /usage --output-format json` (its `command.data.groups`). */
export function agyUsageReport(stdout: string, stderr = ""): UsageReport {
  let data: Json | undefined;
  for (const line of [stdout, ...stdout.split("\n")]) {
    try {
      const parsed = obj(JSON.parse(line));
      const command = obj(parsed?.command);
      if (command?.name === "usage") {
        data = obj(command.data);
        break;
      }
    } catch {
      // not the JSON line
    }
  }
  if (data === undefined)
    return AUTH_RE.test(`${stdout}\n${stderr}`)
      ? { unsupported: true, reason: "Antigravity is not logged in. Run `agy` once and sign in." }
      : { unsupported: true, reason: "Antigravity did not report its usage." };
  const windows: UsageWindow[] = [];
  for (const rawGroup of Array.isArray(data.groups) ? data.groups : []) {
    const group = obj(rawGroup);
    const groupName = str(group?.name);
    for (const rawBucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const b = obj(rawBucket);
      if (b === undefined || b.disabled === true || typeof b.remaining_fraction !== "number")
        continue;
      const window = str(b.window) ?? "";
      const base = WINDOW_LABELS[window] ?? str(b.name) ?? "Limit";
      windows.push({
        id: safeId(str(b.id) ?? `${groupName ?? "group"}-${window}`, 64),
        label: groupName === undefined ? base : `${base} · ${groupName}`,
        usedPercent: percent((1 - b.remaining_fraction) * 100),
        resetsAt: isoTime(b.reset_time),
      });
    }
  }
  return windows.length > 0
    ? { windows }
    : { unsupported: true, reason: "Antigravity reported no usage windows for this login." };
}

/** Antigravity's usage limits (`agy -p /usage`, 4–8 s on a developer Mac). */
export async function agyUsage(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<UsageReport> {
  const r = await runCommand(file, ["-p", "/usage", "--output-format", "json"], opts);
  if (r.timedOut)
    return { unsupported: true, reason: "Antigravity did not report its usage in time." };
  return agyUsageReport(r.stdout, r.stderr);
}
