// Codex, driven through `codex app-server` (verified against codex-cli 0.171.0-alpha.13.2 and the
// protocol types it generates with `codex app-server generate-ts`): JSON-RPC over stdio, one JSON
// object per line without a `jsonrpc` member. `initialize` + `initialized`, then `thread/start`
// or `thread/resume`, `turn/start` per message and `turn/interrupt`. The server streams
// `item/agentMessage/delta`, `item/started`, `item/completed` and `turn/completed`, and asks for
// approvals with `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`.
// Usage: `account/rateLimits/read` and `account/read` (no model call).

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { safeId } from "../events.js";
import type { ChoiceOption, DriverSink, UsageReport, UsageWindow } from "../protocol.js";
import { BaseDriver, type DriverContext, errorText } from "./base.js";
import { checkValue } from "./claude.js";
import {
  type Env,
  isoTime,
  JsonRpcPeer,
  killTree,
  percent,
  spawnAgent,
  spawned,
  summarize,
} from "./process.js";

export const CODEX_MIN_VERSION = "0.171";

/** Codex's permission modes: an approval policy and a sandbox each; the last never asks. */
export const CODEX_MODES: ChoiceOption[] = [
  { id: "default", label: "Ask when needed (write in the project)" },
  { id: "untrusted", label: "Ask before untrusted commands" },
  { id: "read-only", label: "Read only" },
  { id: "full-access", label: "Full access, never ask (yolo)" },
];

const MODE_POLICY: Record<string, { approvalPolicy: string; sandbox: string }> = {
  default: { approvalPolicy: "on-request", sandbox: "workspace-write" },
  untrusted: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
  "read-only": { approvalPolicy: "on-request", sandbox: "read-only" },
  "full-access": { approvalPolicy: "never", sandbox: "danger-full-access" },
};

/** The thread settings of a mode (none: the person's own Codex configuration decides). */
export function codexPolicy(mode: string | undefined): {
  approvalPolicy?: string;
  sandbox?: string;
} {
  if (mode === undefined) return {};
  const p = MODE_POLICY[mode];
  if (p === undefined) throw new Error(`Codex has no permission mode "${mode}".`);
  return p;
}

const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };

const INIT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const DELTA_MAX_CHARS = 16 * 1024;

const APPROVAL_OPTIONS = [
  { id: "accept", label: { zh: "允许", en: "Allow" } },
  { id: "accept-session", label: { zh: "本会话内都允许", en: "Allow for this session" } },
  { id: "decline", label: { zh: "拒绝", en: "Deny" } },
];
const DECISIONS: Record<string, string> = {
  accept: "accept",
  "accept-session": "acceptForSession",
  decline: "decline",
};

/** Starts `codex app-server` and initializes it. */
async function openAppServer(
  file: string,
  opts: { cwd: string; env: Env },
  handlers: Omit<ConstructorParameters<typeof JsonRpcPeer>[1], "jsonrpc">,
  timeoutMs: number,
): Promise<{ proc: ChildProcessWithoutNullStreams; peer: JsonRpcPeer }> {
  const proc = spawnAgent(file, ["app-server"], opts);
  try {
    await spawned(proc);
  } catch (e) {
    throw new Error(`Codex could not start: ${errorText(e)}`);
  }
  const peer = new JsonRpcPeer(proc, { jsonrpc: false, ...handlers });
  try {
    await peer.request("initialize", { clientInfo: CLIENT_INFO, capabilities: null }, timeoutMs);
  } catch (e) {
    await killTree(proc, 1000);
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

export class CodexDriver extends BaseDriver {
  private peer: JsonRpcPeer | undefined;
  private turnId: string | undefined;
  private readonly requests = new Map<string, number | string>();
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
    this.lastError = undefined;
    const effort = this.opts?.effort;
    const model = this.opts?.model;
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
    this.turnId = str(obj(r.turn)?.id) ?? this.turnId;
  }

  protected async cancelTurn(): Promise<void> {
    if (this.peer === undefined || this.turnId === undefined) return;
    await this.peer.request(
      "turn/interrupt",
      { threadId: this.sessionId, turnId: this.turnId },
      this.ms(REQUEST_TIMEOUT_MS),
    );
  }

  protected onProcessGone(): void {
    this.peer = undefined;
    this.requests.clear();
    this.partial.clear();
  }

  protected onTurnEnded(): void {
    this.requests.clear();
    this.partial.clear();
    this.turnId = undefined;
  }

  async answer(requestId: string, optionId: string): Promise<void> {
    const id = this.requests.get(requestId);
    if (id === undefined) return; // answered already, or its turn is over
    const decision = DECISIONS[optionId];
    if (decision === undefined) throw new Error(`Unknown option "${optionId}".`);
    this.requests.delete(requestId);
    this.peer?.respond(id, { decision });
  }

  private async launch(): Promise<JsonRpcPeer> {
    const opts = this.opts;
    if (opts === undefined) throw new Error("This conversation has not started.");
    const policy = codexPolicy(opts.mode);
    const file = this.binary();
    const epoch = this.epoch;
    // a process that dies while it is opened fails the open, not the turn
    let opened = false;
    const { proc, peer } = await openAppServer(
      file,
      { cwd: opts.cwd, env: this.ctx.env },
      {
        onNotification: (method, params) => this.onNotification(method, params, epoch),
        onRequest: (id, method, params, peer) => this.onRequest(peer, id, method, params, epoch),
        onClose: (why) => {
          if (opened) this.processExited(epoch, why);
        },
      },
      this.ms(INIT_TIMEOUT_MS),
    );
    const settings = {
      cwd: opts.cwd,
      ...(opts.model !== undefined && { model: checkValue("model", opts.model) }),
      ...policy,
    };
    try {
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
        const id = str(params.itemId);
        if (id === undefined) return;
        const text = (this.partial.get(id) ?? "") + (str(params.delta) ?? "");
        this.partial.set(id, text);
        if (text.length <= DELTA_MAX_CHARS) this.emit({ type: "delta", messageId: id, text });
        return;
      }
      case "item/started": {
        const item = obj(params.item);
        const id = str(item?.id);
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
        const id = str(item?.id);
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
        const status = str(turn?.status);
        if (status === "failed") {
          const why = str(obj(turn?.error)?.message) ?? this.lastError ?? "Codex failed the turn.";
          this.endTurn("failed", why, epoch);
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
    const command = method === "item/commandExecution/requestApproval";
    if (!command && method !== "item/fileChange/requestApproval") {
      peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
      return;
    }
    const requestId = safeId(`approval-${String(id)}`, 128);
    this.requests.set(requestId, id);
    const reason = str(params.reason);
    const what = command
      ? [str(params.command), str(params.cwd) && `in ${str(params.cwd)}`].filter(Boolean).join("\n")
      : str(params.grantRoot) && `write access under ${str(params.grantRoot)}`;
    this.emit({
      type: "request",
      requestId,
      title: command ? "Allow this command?" : "Allow these file changes?",
      detail: [reason, what].filter((x) => typeof x === "string" && x !== "").join("\n\n"),
      options: APPROVAL_OPTIONS,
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
    const loggedIn =
      account === undefined
        ? null
        : obj(account.account) !== undefined || account.requiresOpenaiAuth === false;
    const models: ChoiceOption[] = [];
    const efforts = new Set<string>();
    for (const raw of Array.isArray(list?.data) ? list.data : []) {
      const m = obj(raw);
      const id = str(m?.model) ?? str(m?.id);
      if (m === undefined || id === undefined || m.hidden === true) continue;
      models.push({ id, label: str(m.displayName) ?? id });
      for (const e of Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts
        : []) {
        const effort = str(obj(e)?.reasoningEffort);
        if (effort !== undefined) efforts.add(effort);
      }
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
    if (obj(account.account) === undefined && account.requiresOpenaiAuth === true)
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
