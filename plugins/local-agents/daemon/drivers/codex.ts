// Codex, driven through `codex app-server` (verified against codex-cli 0.171.0-alpha.13.2 and the
// protocol types it generates with `codex app-server generate-ts`): JSON-RPC over stdio, one JSON
// object per line without a `jsonrpc` member. `initialize` + `initialized`, then `thread/start`
// or `thread/resume`, `turn/start`, `turn/steer` (0.177.4) and `turn/interrupt`. The server streams
// `item/agentMessage/delta`, `item/started`, `item/completed` and `turn/completed`, and asks for
// approvals with `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`.
// Usage: `account/rateLimits/read` and `account/read` (no model call).

import { safeId } from "../events.js";
import { vendorFailure } from "../failure.js";
import type {
  AnswerVerification,
  CodexReadScope,
  DriverEvent,
  DriverSink,
  DriverTurn,
  OwnerReadFence,
} from "../protocol.js";
import { answerLiveApproval, type LiveApprovalEntry } from "./approval-review.js";
import {
  BaseDriver,
  checkChoices,
  type DriverContext,
  errorText,
  LaunchError,
  newNonce,
} from "./base.js";
import { checkValue } from "./claude.js";
import { checkThreadModel, codexCapabilities, threadStorage } from "./codex-capabilities.js";
import { type CodexSample, observeContext } from "./codex-context.js";
import {
  buildCodexLiveApproval,
  CODEX_FILE_CACHE_MAX_BYTES,
  CODEX_NOTIFICATION_RPC_METHODS,
  CODEX_UNRETAINED_IDS_MAX,
  CodexFileChangeCache,
  codexRequestCommand,
  extractCodexScope,
  refuseForeignCodexRequest,
} from "./codex-file-cache.js";
import { codexProbe, codexUsage, codexUsageReport, openAppServer } from "./codex-probe.js";
import {
  type CodexAsk,
  codexAsk,
  completedDetail,
  itemActivity,
  itemStatus,
} from "./codex-protocol.js";
import { CodexReplyProof, matchesNativeTurn } from "./codex-reply-proof.js";
import { CodexSessionReads } from "./codex-session-read.js";
import { type JsonRpcPeer, killTree, ProcessExited, RpcError } from "./process.js";

export {
  CODEX_FILE_CACHE_MAX_BYTES,
  CODEX_UNRETAINED_IDS_MAX,
  type CodexAsk,
  codexAsk,
  codexProbe,
  codexUsage,
  codexUsageReport,
};

const INIT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
const TURN_CONTROL_TIMEOUT_MS = 5_000;

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const DELTA_MAX_CHARS = 16 * 1024;

function classifyLaunchError(e: unknown, sessionId: string | undefined): Error {
  if (e instanceof LaunchError) return e;
  if (e instanceof ProcessExited) return vendorFailure(e.message, "process_exited");
  if (e instanceof RpcError) {
    const failure = vendorFailure(e.message, sessionId ? "resume_failed" : "start_failed");
    if (failure.failureCode !== "resume_failed") return failure;
  }
  return new Error(`Codex could not open the conversation: ${errorText(e)}`);
}

type Terminal = Extract<DriverEvent, { type: "turn" }>;
interface CodexTurn {
  proof?: CodexReplyProof;
  startupId?: string;
  superseded?: boolean;
  firstMessageId?: string;
  acknowledgedId?: string;
  announcedId?: string;
  confirmedStart?: boolean;
  id?: string;
  steered: string[];
  terminal?: Terminal;
  sample?: CodexSample;
  threadId?: string | undefined;
}

// Older responses omit history. Explicit history must be empty in both the
// start reply and the optional thread/started announcement.
function freshThreadId(start: Json, cwd: string): string | undefined {
  const thread = obj(start.thread);
  const id = str(thread?.id);
  if (!thread || !id?.trim()) return;
  for (const source of [start, thread]) {
    if (
      source.error != null ||
      source.forkedFromId != null ||
      source.attachedToThreadId != null ||
      source.parentThreadId != null ||
      ("threadId" in source && source.threadId !== id) ||
      ("cwd" in source && source.cwd !== cwd) ||
      ("preview" in source && source.preview !== "") ||
      ("turns" in source && (!Array.isArray(source.turns) || source.turns.length !== 0))
    )
      return;
    if ("status" in source) {
      const status = obj(source.status)?.type;
      if (status !== "idle" && status !== "notLoaded") return;
    }
  }
  return id;
}

function changesReadScope(method: string) {
  return [
    "thread/started",
    "thread/closed",
    "thread/archived",
    "account/updated",
    "model/rerouted",
    "thread/settings/updated",
  ].includes(method);
}

class ReadStartup {
  coherent = true;
  private announced: string | undefined;

  observe(method: string, params: Json, cwd: string) {
    if (method === "thread/started") this.bind(freshThreadId(params, cwd));
    else if (method === "thread/status/changed") {
      const status = obj(params.status)?.type;
      if (status !== "idle" && status !== "notLoaded") this.coherent = false;
      this.bind(str(params.threadId));
    } else if (changesReadScope(method) || method.startsWith("turn/") || method === "error")
      this.coherent = false;
  }

  private bind(id: string | undefined) {
    if (!id?.trim() || (this.announced && this.announced !== id)) this.coherent = false;
    this.announced = id;
  }

  verify(r: Json, id: string, opts: { model?: string; effort?: string }) {
    this.bind(id);
    const thread = obj(r.thread);
    if (
      (opts.model !== undefined && r.model !== opts.model) ||
      (opts.effort !== undefined &&
        r.reasoningEffort != null &&
        r.reasoningEffort !== opts.effort) ||
      (r.threadId !== undefined && r.threadId !== id) ||
      (thread?.threadId !== undefined && thread.threadId !== id)
    )
      this.coherent = false;
  }
}

export class CodexDriver extends BaseDriver {
  private readonly goalReads = new CodexSessionReads();
  private goalVersion: string | undefined;
  private goalSource(scope: CodexReadScope) {
    const { peer, sessionId: threadId, goalVersion: version, active } = this;
    const bound = this.ownerReadFence(scope);
    if (!bound || !version || !peer || !threadId || !this.storage || !scope.readConnectionId)
      return;
    const native = active?.id;
    const current = () =>
      bound() &&
      this.peer === peer &&
      this.goalVersion === version &&
      this.active === active &&
      (scope.turnId === null
        ? !active
        : !!native &&
          active?.id === native &&
          active.acknowledgedId === native &&
          active.confirmedStart === true &&
          active.threadId === threadId &&
          !active.superseded &&
          !active.steered.length);
    if (current()) return { peer, threadId, version, current };
    return;
  }

  commandHint(scope: CodexReadScope) {
    const source = this.goalSource(scope);
    return source && this.goalReads.catalog(scope, source);
  }
  async readGoal(scope: CodexReadScope, fence: OwnerReadFence) {
    const source = this.goalSource(scope);
    return source && this.goalReads.read(scope, source, fence);
  }
  private peer: JsonRpcPeer | undefined;
  private active: CodexTurn | undefined;
  private lastCompletedId: string | undefined;
  private storage: ReturnType<typeof threadStorage>;
  protected readonly requests = new Map<string, LiveApprovalEntry>();
  private readonly fileChanges = new CodexFileChangeCache();
  private readonly partial = new Map<string, string>();
  private readonly titles = new Map<string, string>();
  private lastError: string | undefined;

  private currentNativeTurnId(): string | undefined {
    return this.active?.id ?? this.active?.acknowledgedId ?? this.active?.announcedId;
  }

  private matchesCodexScope(
    peer: object | undefined,
    epoch: number,
    scope: { threadId?: string | undefined; turnId?: string | undefined },
  ): boolean {
    if (peer !== this.peer || epoch !== this.epoch) return false;
    if (scope.threadId !== undefined && scope.threadId !== this.sessionId) return false;
    if (scope.turnId === undefined) return true;
    if (!this.active) return false;
    const currentTurn = this.currentNativeTurnId();
    if (currentTurn !== undefined) return scope.turnId === currentTurn;
    return scope.turnId !== this.lastCompletedId;
  }

  private closeRequestsWhere(
    pred: (entry: LiveApprovalEntry) => boolean,
    reason: "cancelled" | "superseded",
    epoch = this.epoch,
    sendRefusal = false,
  ): void {
    const hadOpen = this.requests.size > 0;
    const closed: LiveApprovalEntry[] = [];
    for (const [k, entry] of this.requests) {
      if (!pred(entry)) continue;
      this.requests.delete(k);
      closed.push(entry);
    }
    if (hadOpen && !this.requests.size) this.observationChanged();
    for (const entry of closed) {
      if (sendRefusal) entry.cancel?.();
      this.emit({ type: "request_closed", requestId: entry.requestId, reason }, epoch);
    }
  }

  constructor(ctx: DriverContext, sink: DriverSink) {
    super("codex", ctx, sink);
  }

  protected async reattach(): Promise<boolean> {
    await this.launch();
    return true;
  }

  protected async beginTurn(text: string, initialMessageId?: string): Promise<void> {
    const fresh =
      initialMessageId?.trim() &&
      this.opts?.initiator === "person" &&
      !this.peer &&
      this.sessionId === undefined;
    const epoch = this.epoch;
    this.goalReads.invalidate();
    const active: CodexTurn = { steered: [] };
    this.active = active;
    const peer = this.peer ?? (await this.launch());
    this.checkDelivery();
    this.lastError = undefined;
    if (
      fresh &&
      active.startupId === this.sessionId &&
      !active.superseded &&
      this.active === active &&
      this.peer === peer &&
      this.epoch === epoch
    )
      active.proof = new CodexReplyProof(this.sessionId, this.nonce, text);
    active.threadId = this.sessionId;
    const effort = this.opts?.effort;
    const model = this.opts?.model;
    await peer.request<Json>(
      "turn/start",
      {
        threadId: this.sessionId,
        input: [{ type: "text", text, text_elements: [] }],
        ...(effort !== undefined && { effort: checkValue("effort", effort) }),
        ...(model !== undefined && { model: checkValue("model", model) }),
      },
      this.ms(REQUEST_TIMEOUT_MS),
      (response) => {
        // Capture before another line in this chunk. Keep steering's async timing unchanged.
        const turn = obj(obj(response)?.turn);
        const id = str(turn?.id);
        if (!id || this.active !== active || this.peer !== peer) return;
        if (epoch === this.epoch) active.proof?.acknowledge(response, this.sessionId);
        if (
          id === this.lastCompletedId ||
          !matchesNativeTurn(response, this.sessionId, "inProgress") ||
          (active.announcedId && active.announcedId !== id)
        )
          this.loseGoalScope();
        active.acknowledgedId = id;
        if (turn?.status === "inProgress") {
          active.confirmedStart = true;
          this.confirmed("running");
        }
      },
    );
    if (active.acknowledgedId) active.id = active.acknowledgedId;
  }

  private discardReply(epoch = this.epoch) {
    if (!this.active || epoch !== this.epoch) return;
    this.active.superseded = true;
    this.active.proof?.discard();
  }

  override async send(text: string, interrupt: boolean, turn?: DriverTurn): Promise<void> {
    const active = this.active;
    const peer = this.peer;
    // Even a refused steer can race completion. Invalidate before dispatch, including
    // queued input or interruption while thread/start is still in flight.
    this.discardReply();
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
    const active = this.active;
    const replyMessageId = active?.proof?.take(this.sessionId);
    if (replyMessageId && replyMessageId === active?.firstMessageId && event.state === "ended")
      event = Object.freeze({ ...event, replyMessageId });
    const sample = active?.sample;
    const terminal =
      sample && sample !== "discard" && event.state === "ended"
        ? Object.freeze({ ...event, contextWindow: sample })
        : event;
    if (active) active.terminal = terminal;
    super.reportTurn(terminal);
    for (const id of active?.steered ?? []) super.reportTurn(terminal, id);
  }

  protected async cancelTurn(): Promise<void> {
    if (this.active) this.active.sample = "discard";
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
    this.active?.proof?.discard();
    if (this.active) this.active.sample = "discard";
    this.goalVersion = undefined;
    this.goalReads.invalidate();
    this.peer = undefined;
    this.lastCompletedId = undefined;
    this.requests.clear();
    this.fileChanges.clear();
    this.partial.clear();
    this.titles.clear();
  }

  protected onTurnEnded(): void {
    this.requests.clear();
    this.fileChanges.clear();
    this.partial.clear();
    this.titles.clear();
    this.active = undefined;
  }

  async answer(requestId: string, optionId: string, verify?: AnswerVerification): Promise<boolean> {
    return answerLiveApproval({
      requests: this.requests,
      requestId,
      optionId,
      verify,
      isIdentityCurrent: (id) =>
        this.matchesCodexScope(id.peer, id.epoch, {
          threadId: id.nativeThreadId,
          turnId: id.nativeTurnId,
        }),
      now: this.ctx.now,
      onBeforeDeliver: (_entry, optId) => {
        if (optId === "abort" && this.active) {
          this.active.proof?.discard();
          this.active.sample = "discard";
        }
      },
      onAfterRemove: () => {
        if (!this.requests.size) this.observationChanged();
      },
      onDeliveryFailed: (entry) => this.handleBrokenChannel(requestId, entry.identity.epoch),
    });
  }

  /** An item's event id: the process's nonce first (item ids may repeat across processes). */
  private itemId(raw: unknown): string | undefined {
    const id = str(raw);
    return id === undefined ? undefined : safeId(`${this.nonce}-${id}`, 128);
  }

  private observeStartup(start: Json, cwd: string, epoch: number) {
    const active = this.active;
    if (epoch !== this.epoch || !active || active.superseded) return;
    const id = freshThreadId(start, cwd);
    if (!id || (active.startupId && active.startupId !== id)) this.discardReply(epoch);
    else active.startupId = id;
  }

  private recordNewThread(
    r: Json,
    opts: NonNullable<CodexDriver["opts"]>,
    selected: boolean,
    capabilities: Awaited<ReturnType<typeof codexCapabilities>>,
    epoch: number,
  ): string {
    if (selected) checkThreadModel(opts, str(r.model), capabilities);
    const id = str(obj(r.thread)?.id);
    if (id === undefined) throw new Error("Codex started no thread.");
    this.observeStartup(r, opts.cwd, epoch);
    this.sessionId = id;
    this.emit({ type: "session", sessionId: id }, epoch);
    return id;
  }

  private launchSettings(opts: NonNullable<CodexDriver["opts"]>) {
    const policy = this.admittedMode().native.settings;
    if (!policy) throw Error("Missing Codex settings.");
    return {
      cwd: opts.cwd,
      ...(opts.model !== undefined && { model: checkValue("model", opts.model) }),
      ...policy,
    };
  }

  private async launch(): Promise<JsonRpcPeer> {
    const opts = this.opts;
    if (opts === undefined) throw new Error("This conversation has not started.");
    const file = this.binary();
    const settings = this.launchSettings(opts);
    const original = await this.checkDedicatedVersion(file);
    this.claimLaunch(original);
    const epoch = this.epoch;
    this.nonce = newNonce();
    // a process that dies while it is opened fails the open, not the turn
    let opened = false;
    const startup = new ReadStartup();
    const { proc, peer } = await openAppServer(
      original.file,
      { cwd: opts.cwd, env: this.ctx.env },
      {
        onNotification: (method, params) => {
          if (!opened) startup.observe(method, params, opts.cwd);
          if (method === "thread/started") this.observeStartup(params, opts.cwd, epoch);
          if (opened && this.peer === peer) this.onNotification(method, params, epoch);
          else if (isTurnEvent(method)) this.discardReply(epoch);
        },
        onLoss: () => {
          startup.coherent = false;
          if (epoch === this.epoch && opened && this.peer === peer) this.loseGoalScope();
          this.discardReply(epoch);
        },
        onRequest: (id, method, params, peer) => this.onRequest(peer, id, method, params, epoch),
        onClose: (why) => {
          if (opened && this.peer === peer) this.processExited(epoch, why);
        },
      },
      this.ms(INIT_TIMEOUT_MS),
      (proc) => {
        this.recordLaunch(proc);
      },
    );
    try {
      const selected =
        this.sessionId === undefined && (opts.model !== undefined || opts.effort !== undefined);
      const capabilities = await codexCapabilities(peer, this.ms(INIT_TIMEOUT_MS), selected);
      await this.keepIfCurrent(epoch, proc);
      if (capabilities.loggedIn === false)
        throw new LaunchError(
          "Codex is not logged in. Run `codex login` on this computer.",
          "not_logged_in",
        );
      if (selected) checkChoices(opts, capabilities);
      let r: Json;
      let threadId: string;
      if (this.sessionId !== undefined) {
        threadId = this.sessionId;
        r = await peer.request<Json>(
          "thread/resume",
          { threadId, ...settings, excludeTurns: true },
          this.ms(REQUEST_TIMEOUT_MS),
        );
      } else {
        r = await peer.request<Json>("thread/start", settings, this.ms(REQUEST_TIMEOUT_MS));
        threadId = this.recordNewThread(r, opts, selected, capabilities, epoch);
        if (freshThreadId(r, opts.cwd) !== threadId) startup.coherent = false;
      }
      this.storage = threadStorage(r, threadId, opts.cwd);
      startup.verify(r, threadId, opts);
    } catch (e) {
      await killTree(proc, 1000);
      throw classifyLaunchError(e, this.sessionId);
    }
    await this.keepIfCurrent(epoch, proc);
    opened = true;
    this.proc = proc;
    this.goalVersion = startup.coherent ? original.codexVersion : undefined;
    this.peer = peer;
    return peer;
  }

  private handleAgentMessageDelta(params: Json): void {
    const id = this.itemId(params.itemId);
    if (id === undefined) return;
    const before = this.partial.get(id) ?? "";
    if (before.length > DELTA_MAX_CHARS) return;
    const text = before + (str(params.delta) ?? "");
    this.partial.set(id, text);
    if (text.length <= DELTA_MAX_CHARS) this.emit({ type: "delta", messageId: id, text });
  }

  private recordStartedItem(params: Json, item: Json, epoch: number): void {
    const threadId = str(params.threadId);
    const turnId = str(params.turnId);
    if (!threadId || !turnId || !this.matchesCodexScope(this.peer, epoch, { threadId, turnId })) {
      return;
    }
    const recorded = this.fileChanges.record(threadId, turnId, item);
    if (!recorded?.changed) return;
    this.closeRequestsWhere(
      (r) =>
        r.identity.nativeThreadId === threadId &&
        r.identity.nativeTurnId === turnId &&
        r.identity.nativeItemId === recorded.itemId,
      "superseded",
      epoch,
      true,
    );
  }

  private handleItemStarted(params: Json, epoch: number): void {
    const item = obj(params.item);
    if (item !== undefined) this.recordStartedItem(params, item, epoch);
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
  }

  private handleItemCompleted(params: Json): void {
    const item = obj(params.item);
    const threadId = str(params.threadId);
    const turnId = str(params.turnId);
    const rawItemId = str(item?.id);
    if (threadId && turnId && rawItemId) this.fileChanges.complete(threadId, turnId, rawItemId);
    const id = this.itemId(item?.id);
    if (item === undefined || id === undefined) return;
    if (item.type === "agentMessage") {
      this.partial.delete(id);
      const text = str(item.text) ?? "";
      if (text.trim() !== "") {
        const active = this.active;
        this.emit({ type: "message", messageId: id, text });
        if (active?.proof) active.firstMessageId ??= id;
      }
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
  }

  private handleTurnCompleted(params: Json, epoch: number): void {
    const turn = obj(params.turn);
    if (params.threadId !== undefined && params.threadId !== this.sessionId) return;
    const expected = this.active?.acknowledgedId;
    if (expected && turn?.id !== expected) return;
    // A completion can replay before the queued successor's start reply.
    if (!expected && this.lastCompletedId && turn?.id === this.lastCompletedId) return;
    if (this.active?.proof && this.observe() !== "running") this.active.proof.discard();
    if (this.busy && this.active) this.lastCompletedId = str(turn?.id);
    if (
      turn?.status === "completed" &&
      params.threadId === this.sessionId &&
      this.active?.confirmedStart
    )
      this.confirmed("idle", this.storage);
    if (turn?.status === "failed") {
      const why = str(obj(turn.error)?.message) ?? this.lastError ?? "Codex failed the turn.";
      this.endTurn("failed", vendorFailure(why), epoch);
    } else this.endTurn("ended", undefined, epoch);
  }

  private loseGoalScope() {
    this.goalVersion = undefined;
    this.goalReads.invalidate();
  }

  private observeReadScope(method: string, params: Json) {
    if (
      method.startsWith("thread/goal/") ||
      method.startsWith("turn/") ||
      method === "error" ||
      method === "thread/status/changed"
    )
      this.goalReads.invalidate();
    if (changesReadScope(method)) return this.loseGoalScope();
    if (method === "thread/status/changed") {
      const status = obj(params.status)?.type;
      if (params.threadId !== this.sessionId || status !== (this.active ? "active" : "idle"))
        this.loseGoalScope();
    }
    if (method !== "turn/started" && method !== "turn/completed") return;
    const turn = this.active;
    const id = str(obj(params.turn)?.id);
    if (
      !turn ||
      !id?.trim() ||
      id === this.lastCompletedId ||
      !matchesNativeTurn(
        params,
        this.sessionId,
        method === "turn/started" ? "inProgress" : "completed",
      ) ||
      params.threadId !== this.sessionId ||
      (turn.acknowledgedId && id !== turn.acknowledgedId) ||
      (turn.announcedId && id !== turn.announcedId)
    ) {
      this.loseGoalScope();
      return;
    }
    turn.announcedId = id;
  }

  private onNotification(method: string, params: Json, epoch: number): void {
    if (epoch !== this.epoch) return;
    this.observeReadScope(method, params);
    const active = this.active;
    active?.proof?.observe(method, params, this.sessionId);
    if (active?.confirmedStart)
      active.sample = observeContext(active, method, params, this.sessionId);
    switch (method) {
      case "item/agentMessage/delta":
        this.handleAgentMessageDelta(params);
        return;
      case "item/started":
        this.handleItemStarted(params, epoch);
        return;
      case "item/completed":
        this.handleItemCompleted(params);
        return;
      case "serverRequest/resolved":
        this.handleServerRequestResolved(params, epoch);
        return;
      case "error":
        if (params.willRetry !== true) {
          this.lastError = str(obj(params.error)?.message) ?? this.lastError;
        }
        return;
      case "turn/completed":
        this.handleTurnCompleted(params, epoch);
        return;
      default:
    }
  }

  private handleServerRequestResolved(params: Json, epoch: number): void {
    const rpcId = params.requestId;
    if (typeof rpcId !== "string" && typeof rpcId !== "number") return;
    if (
      params.threadId !== undefined &&
      params.threadId !== null &&
      params.threadId !== this.sessionId
    )
      return;
    this.closeRequestsWhere(
      (r) => r.identity.peer === this.peer && r.identity.nativeRequestId === rpcId,
      "cancelled",
      epoch,
    );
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
    // Always retire any live request sharing this native RPC ID before dispatching the method.
    this.closeRequestsWhere(
      (r) => r.identity.peer === peer && r.identity.nativeRequestId === id,
      "superseded",
      epoch,
    );
    this.goalReads.invalidate();
    // A notification carrying an RPC ID goes down the request path instead.
    if (CODEX_NOTIFICATION_RPC_METHODS.has(method)) this.discardReply(epoch);
    const scope = extractCodexScope(method, params);
    const foreign = !scope.ok || !this.matchesCodexScope(peer, epoch, scope);
    const itemId = str(params.itemId);
    const cachedChanges =
      !foreign && method === "item/fileChange/requestApproval"
        ? this.fileChanges.lookup(scope.threadId, scope.turnId, itemId)
        : undefined;
    const ask = codexAsk(method, params, this.opts?.cwd, cachedChanges);
    if (ask === undefined) {
      peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
      return;
    }
    if (foreign) {
      refuseForeignCodexRequest(peer, id, ask);
      return;
    }
    if (ask.unavailable) {
      this.notice("approval_unavailable");
      return;
    }
    const requestId = this.nextRequestId("cx");
    const entry = buildCodexLiveApproval({ requestId, peer, rpcId: id, epoch, scope, itemId, ask });
    this.trackRequest(this.requests, requestId, entry);
    const command = codexRequestCommand(params.command);
    const cwd = typeof params.cwd === "string" ? params.cwd : this.opts?.cwd;
    this.emit({
      type: "request",
      requestId,
      purpose: ask.purpose,
      title: ask.title,
      ...(ask.detail !== undefined && { detail: ask.detail }),
      ...(entry.review !== undefined && { review: entry.review }),
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      options: ask.options.map(({ id: oid, label, decision }) => ({ id: oid, label, decision })),
    });
  }
}

function isTurnEvent(method: string): boolean {
  return method.startsWith("turn/") || method.startsWith("item/") || method === "error";
}
