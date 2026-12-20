// Sessions: one per conversation, each with a directory under the state directory (`meta.json`
// and the append-only `events.jsonl`) and, while it is in use, a driver process. The manager turns
// what a driver reports into external events in order, keeps the running flag the roll check reads,
// and picks up after a restart of the daemon.

import { readFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AnswerDecision,
  ExternalConversationState,
  ExternalEvent,
  ExternalRequestCloseReason,
  ExternalTurnFailureCode,
  ServiceAdmission,
  ServiceControlEnvelope,
  TreeStop,
} from "@capybara-hq/plugin-sdk";
import {
  type LocalAgentModeSpec,
  localAgentModePolicy,
  SERVICE_DISPATCH_GENERATION_FILE,
} from "@capybara-hq/plugin-sdk";
import { driverMode, mappingDigest } from "./drivers/modes.js";
import { recordProcess } from "./drivers/process.js";
import { DeltaCoalescer, type EventEmitter, toExternalEvents } from "./events.js";
import { failureFields, LaunchError } from "./failure.js";
import type {
  AgentKind,
  AgentRegistry,
  AgentRequest,
  Driver,
  DriverEvent,
  DriverSessionOptions,
} from "./protocol.js";
import { isAgentKind, OPEN_REQUESTS_MAX } from "./protocol.js";
import { ServiceRestarting, sameTree, TreeStore, targetOf } from "./trees.js";
import { admittedDirectory } from "./workspace.js";

/** The longest conversation id a session is kept for (it names a directory). */
export const MAX_CONVERSATION_ID = 160;

export class TreeGone extends Error {
  constructor() {
    super("The local agent process has stopped.");
  }
}
// Per-conversation recent receipt cache. A miss proves nothing about acceptance.
// The kernel must never redispatch accepted or uncertain messages, even past this
// window or after replacement. Tree and placement fences apply independently.
const HANDLED_MAX = 100;
type Receipt = { messageId: string; work: TreeStop };
type DispatchResult = undefined | "already_handled";
type EndReason = import("./events.js").TreeEnded["payload"]["reason"];

export interface OpenRequest {
  requestId: string;
  turnId: string;
  options: { id: string; decision: AnswerDecision }[];
}

/** The `external_request_closed` events of `ids`. */
function closeEvents(ids: string[], reason: ExternalRequestCloseReason): ExternalEvent[] {
  return ids.map((requestId) => ({
    type: "external_request_closed",
    payload: { requestId, reason },
  }));
}

export const NOT_FOUND_MESSAGE =
  "This conversation has no session on this device (it was deleted or never started).";
export const RESUME_FAILED_MESSAGE =
  "The agent could not pick its session up again after a restart. Start a new conversation.";
export const REQUEST_CLOSED_MESSAGE =
  "The agent no longer waits for this answer: its turn was stopped, interrupted or ended before the answer arrived.";

export interface SessionMeta {
  conversationId: string;
  kind: AgentKind;
  /** The project path, or null in free mode (the person's home directory). */
  cwd: string | null;
  model?: string;
  effort?: string;
  mode: string;
  orgId: string;
  accountId: string;
  deviceId: string;
  /** The agent's own session id, set once the driver reports it. */
  driverSessionId?: string;
  driverVersion?: string;
  driverCwd?: string;
  /** A turn is running (written before the driver is called, cleared when the turn ends). */
  running: boolean;
  /** Every accepted, unfinished turn, independent of queue order and receipt eviction. */
  pendingTurns: { treeId: string; turnId: string }[];
  /** Pre-binding journals recorded only the count. */
  outstanding?: number;
  /** The last message ids handled, newest last. */
  handled: (Receipt | string)[];
  /**
   * The ids of the requests sent to the conversation and not yet answered or closed (as sent,
   * after `safeId`): closed with `external_request_closed` once nobody can answer them.
   */
  openRequests?: OpenRequest[];
}

/**
 * Marks `e` as already reported: the daemon emitted it as an `external_turn` `failed` of the
 * conversation, and its reply says so (`reported`), so the caller does not report it again.
 */
export function reported(e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  (err as { reported?: boolean }).reported = true;
  return err;
}

/** Whether {@link reported} marked `e`. */
export const isReported = (e: unknown): boolean =>
  e instanceof Error && (e as { reported?: boolean }).reported === true;

/** An answer to a request no agent holds any more: refused, and nothing changed. */
export function requestClosed(): Error {
  const err = new Error(REQUEST_CLOSED_MESSAGE);
  (err as { code?: string }).code = "request_closed";
  return err;
}

/** Whether `e` is a {@link requestClosed} refusal. */
export const isRequestClosed = (e: unknown): boolean =>
  e instanceof Error && (e as { code?: unknown }).code === "request_closed";

/** The sessions on disk: `<state>/sessions/<conversation>/{meta.json,events.jsonl}`. */
export class SessionStore {
  private readonly root: string;

  constructor(readonly stateDir: string) {
    this.root = join(stateDir, "sessions");
  }

  /** One directory per id: the id's bytes in base64url, so no two ids share one. */
  dir(conversationId: string): string {
    if (conversationId.length > MAX_CONVERSATION_ID)
      throw new Error("The conversation id is too long.");
    return join(this.root, Buffer.from(conversationId).toString("base64url"));
  }

  async write(meta: SessionMeta): Promise<void> {
    const dir = this.dir(meta.conversationId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, "meta.json.tmp");
    await writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
    await rename(tmp, join(dir, "meta.json"));
  }

  async read(conversationId: string): Promise<SessionMeta | undefined> {
    try {
      const meta = JSON.parse(
        await readFile(join(this.dir(conversationId), "meta.json"), "utf8"),
      ) as SessionMeta;
      // Protocol 8 persisted a CLI session ID without an owner binding. Only
      // recovery can close its outstanding work. Never adopt it for a new owner.
      if (!meta.orgId || !meta.accountId || !meta.deviceId)
        throw Error("This session has no owner binding. Start a new conversation.");
      return meta;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return undefined;
    }
  }

  async list(): Promise<SessionMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const name of names) {
      try {
        metas.push(
          JSON.parse(await readFile(join(this.root, name, "meta.json"), "utf8")) as SessionMeta,
        );
      } catch {
        // a directory without a readable meta is not a session
      }
    }
    return metas;
  }

  async appendEvents(conversationId: string, events: ExternalEvent[]): Promise<void> {
    if (events.length === 0) return;
    const file = join(this.dir(conversationId), "events.jsonl");
    await appendFile(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, {
      mode: 0o600,
    });
  }

  async remove(conversationId: string): Promise<void> {
    await rm(this.dir(conversationId), { recursive: true, force: true });
  }
}

interface Live {
  meta: SessionMeta;
  driver: Driver;
  /** Driver events and the calls that change a session run one after another. */
  chain: Promise<unknown>;
  binding: ServiceAdmission;
  requests: Map<string, Extract<DriverEvent, { type: "request" }>>;
  revoked?: boolean;
  stopping?: Promise<void>;
  endReason?: EndReason;
  processExited?: boolean;
  retryMs?: number;
  timer?: NodeJS.Timeout;
  activeTurnId?: string;
}

export interface SessionManagerOptions {
  store: SessionStore;
  placementId?: string | undefined;

  emitter: EventEmitter;
  registry: AgentRegistry;
  /** The home directory free mode runs in (default the person's own). */
  home?: string;
  log?: (message: string) => void;
}

export class SessionManager {
  private readonly live = new Map<string, Live>();
  private readonly store: SessionStore;
  private readonly emitter: EventEmitter;
  private readonly registry: AgentRegistry;
  private readonly trees: TreeStore;
  private readonly home: string;
  private readonly log: (message: string) => void;
  /** Partial text, coalesced and sent live (never through the durable outbox). */
  private readonly deltas: DeltaCoalescer;

  constructor(opts: SessionManagerOptions) {
    this.store = opts.store;
    this.emitter = opts.emitter;
    this.registry = opts.registry;
    this.trees = new TreeStore(
      opts.store.stateDir,
      opts.placementId,
      (conversationId, event) => this.emitter.emit({ conversationId, events: [event] }),
      opts.log,
    );
    this.home = opts.home ?? homedir();
    this.log = opts.log ?? (() => undefined);
    this.deltas = new DeltaCoalescer((body) => {
      this.emitter.emitLive(body);
    });
  }

  /** Set when the daemon exits: nothing more is written. */
  private closed = false;

  /**
   * The daemon exits: every agent process ends and what the drivers still report is dropped (a
   * turn that was running is reported as interrupted by the next daemon's `recover`).
   */
  async close(): Promise<void> {
    this.closed = true;
    this.trees.close();
    this.deltas.close();
    const lives = [...this.live.values()];
    for (const live of lives) {
      live.revoked = true;
      clearTimeout(live.timer);
      try {
        this.trees.fence(live.binding);
      } catch {
        this.log("Could not persist tree fence on shutdown.");
      }
    }
    await Promise.all(
      lives.map((l) =>
        l.driver.stop().catch((e: unknown) => this.log(`stop on close: ${String(e)}`)),
      ),
    );
    await Promise.all(lives.map((l) => l.chain.catch(() => undefined)));
  }

  /** The reason a restart now would lose a running turn, or undefined. */
  busyReason(): string | undefined {
    const n = [...this.live.values()].filter((s) => s.meta.running).length;
    return n === 0 ? undefined : `${n} agent turn${n === 1 ? " is" : "s are"} running`;
  }

  /**
   * Close pending requests before recovery publishes any terminal notifications.
   */
  async recover(): Promise<void> {
    for (const meta of await this.store.list()) {
      const open = meta.openRequests ?? [];
      if (!meta.running && open.length === 0) continue;
      const wasRunning = meta.running;
      const pending = meta.pendingTurns;
      const outstanding = pending?.length ?? meta.outstanding ?? 1;
      meta.running = false;
      meta.pendingTurns = [];
      delete meta.outstanding;
      meta.openRequests = [];
      await this.store.write(meta);
      await this.emitExternal(meta.conversationId, [
        ...closeEvents(
          open.map((r) => r.requestId),
          "restarted",
        ),
      ]);
      if (wasRunning) {
        for (let i = 0; i < outstanding; i++)
          await this.emitExternal(meta.conversationId, [
            {
              type: "external_turn",
              // A legacy journal has no trustworthy binding. Its failure is display only.
              payload: { ...pending?.[i], state: "failed", code: "process_exited" },
            },
          ]);
      }
      if (wasRunning) await this.emitState(meta.conversationId, "idle");
    }
    await this.trees.recover();
  }

  /**
   * Closes the session's open requests with `reason` (nobody can answer them any more): the
   * kernel resolves their inbox items and refuses later answers.
   */
  private async closeRequests(
    live: Live,
    reason: ExternalRequestCloseReason,
    open = this.takeOpen(live),
  ): Promise<void> {
    if (open.length === 0) return;
    await this.store.write(live.meta);
    await this.emitExternal(live.meta.conversationId, closeEvents(open, reason));
  }

  /**
   * Takes the session's open requests out of its record (the caller closes them): every one, or
   * only those raised by turns up to `upTo`.
   */
  private takeOpen(live: Live, turnId?: string): string[] {
    const open = live.meta.openRequests ?? [];
    live.meta.openRequests = open.filter((r) => turnId !== undefined && r.turnId !== turnId);
    const closed = open.filter((r) => !live.meta.openRequests?.includes(r)).map((r) => r.requestId);
    for (const id of closed) live.requests.delete(id);
    return closed;
  }

  private readonly calls = new Map<string, Promise<DispatchResult>>();

  private dispatchClosed = false;

  invalidateDispatch() {
    this.dispatchClosed = true;
  }

  // The supervisor publishes this UUID only while dispatch is ready. Keep the
  // captured value on the request, never on the live tree that can outlast it.
  dispatchGeneration(): string | undefined {
    if (this.dispatchClosed) return undefined;
    try {
      const value = readFileSync(
        join(this.store.stateDir, SERVICE_DISPATCH_GENERATION_FILE),
        "utf8",
      );
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))
        return value;
    } catch {
      // A missing or unreadable marker denies new work during disconnect and recovery.
    }
    return undefined;
  }

  private requireDispatch(generation: string) {
    if (this.dispatchGeneration() !== generation)
      throw Error("The device connection changed before dispatch.");
  }
  /** Serialize calls per conversation. A stop control fences dispatch immediately, even during a launch. */
  handle(
    req: Extract<AgentRequest, { conversationId: string }>,
    a?: ServiceAdmission,
    generation?: string,
  ): Promise<DispatchResult> {
    const id = req.conversationId;
    const run = (this.calls.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) throw Error("Service is closing.");
        if (req.op === "delete" || req.op === "stop") {
          const live = this.live.get(id);
          if (live) await this.terminate(live, "cancelled");
          if (req.op === "delete") await this.store.remove(id);
          return;
        }
        if (!a || a.conversationId !== id) throw Error("Missing or mismatched admission.");
        if (!generation) throw Error("The device is not ready for dispatch.");
        this.requireDispatch(generation);
        if (!isAgentKind(a.agent)) throw Error("Unsupported local agent.");
        const mapping = driverMode(a.agent, a.mode);
        if (mappingDigest(a.agent, mapping) !== a.modeDigest)
          throw Error("The agent mode mapping has changed.");
        this.trees.validate(a);
        if (req.op === "answer") {
          await this.answer(req, a, generation);
          return;
        }
        return this.dispatch(req, a, generation, mapping);
      })
      .finally(() => {
        if (this.calls.get(id) === run) this.calls.delete(id);
      });
    this.calls.set(id, run);
    return run;
  }

  private assertLive(live: Live) {
    if (this.closed || live.revoked || this.live.get(live.meta.conversationId) !== live)
      throw Error("The tree has stopped.");
  }

  private identity(live: Live, a: ServiceAdmission) {
    const original = live.binding;
    if (
      !sameTree(original, a) ||
      original.orgId !== a.orgId ||
      original.accountId !== a.accountId ||
      original.deviceId !== a.deviceId ||
      original.conversationId !== a.conversationId ||
      original.agent !== a.agent ||
      original.mode !== a.mode ||
      original.root !== a.root ||
      original.cwd !== a.cwd ||
      (a.initiator === "agent" &&
        (original.initiator !== "agent" || a.taskId !== original.taskId)) ||
      original.modeDigest !== a.modeDigest
    )
      throw Error("Admission does not match this live tree.");
  }
  private check(live: Live, a: ServiceAdmission, generation: string) {
    this.identity(live, a);
    this.assertLive(live);
    try {
      admittedDirectory(a, live.meta.cwd, this.home);
    } catch {
      throw new LaunchError("The project directory is unavailable.", "invalid_cwd");
    }
    this.requireDispatch(generation);
  }

  private async dispatch(
    req: Extract<AgentRequest, { op: "start" | "send" }>,
    a: ServiceAdmission,
    generation: string,
    mapping: LocalAgentModeSpec,
  ): Promise<DispatchResult> {
    if (!isAgentKind(a.agent)) throw Error("Unsupported local agent.");
    const { action } = a;
    if ((action.kind !== "launch" && action.kind !== "turn") || action.messageId !== req.messageId)
      throw Error("Wrong action or message.");
    if (
      req.op === "start" &&
      (req.kind !== a.agent ||
        localAgentModePolicy(req.kind, a.initiator, req.mode).mode !== a.mode)
    )
      throw Error("Wrong agent or mode.");
    const id = req.conversationId;
    const current = this.live.get(id);
    const existing = current?.meta ?? (await this.store.read(id));
    if (
      existing &&
      (existing.orgId !== a.orgId ||
        existing.accountId !== a.accountId ||
        existing.deviceId !== a.deviceId ||
        existing.kind !== a.agent ||
        (req.op === "start" && req.cwd !== existing.cwd))
    )
      throw Error("Session identity mismatch.");
    const previous = existing?.handled.find(
      (r) => (typeof r === "string" ? r : r.messageId) === req.messageId,
    );
    if (current && sameTree(current.binding, a)) this.identity(current, a);
    if (action.kind === "launch" && previous) {
      if (typeof previous === "string") throw Error("Cannot verify the original tree receipt.");
      if (sameTree(previous.work, a)) return;
      // A separate receipt never grants or stops the tree that accepted the message.
      await this.trees.unused(a);
      return "already_handled";
    }
    if (action.kind === "turn") {
      if (!current || current.revoked || !sameTree(current.binding, a)) {
        if (previous) throw Error("A previous tree already accepted this message.");
        throw new TreeGone();
      }
      if (previous || current.meta.pendingTurns.some((t) => t.turnId === req.messageId)) return;
      if (req.op !== "send") throw Error("A launch cannot replace a live tree.");
      this.check(current, a, generation);
      await this.exclusive(current, async () => {
        if (current.revoked) throw new TreeGone();
        this.check(current, a, generation);
        const meta = current.meta;
        meta.handled = [...meta.handled, { messageId: req.messageId, work: targetOf(a) }].slice(
          -HANDLED_MAX,
        );
        meta.running = true;
        meta.pendingTurns.push({ treeId: a.treeId, turnId: req.messageId });
        await this.store.write(meta);
        if (req.interrupt)
          await this.closeRequests(current, current.driver.interruptReason ?? "superseded");
        await this.emitState(id, "running");
        try {
          this.check(current, a, generation);
          await current.driver.send(req.text, req.interrupt, {
            messageId: req.messageId,
            checkTurn: this.guard(current, a, generation, req.messageId),
            ...(a.initiator === "person" && {
              checkSteer: () => this.check(current, a, generation),
            }),
          });
        } catch (e) {
          if (!current.revoked) await this.failTurn(current, req.messageId, e);
          throw reported(e);
        }
      });
      return;
    }
    if (current) {
      if (!current.revoked || sameTree(current.binding, a))
        throw Error("A launch requires a fresh tree.");
      try {
        await this.terminate(current, "interrupted");
      } catch {
        throw new ServiceRestarting("reconciliation_pending");
      }
    }
    if (!existing && req.op !== "start") throw new LaunchError(NOT_FOUND_MESSAGE, "resume_failed");
    if (existing && existing.mode !== a.mode && a.initiator !== "person")
      throw Error("Only the owner can change modes.");
    const meta: SessionMeta = existing ?? {
      conversationId: id,
      kind: a.agent,
      orgId: a.orgId,
      accountId: a.accountId,
      deviceId: a.deviceId,
      cwd: req.op === "start" ? req.cwd : null,
      ...(req.op === "start" && req.model !== undefined && { model: req.model }),
      ...(req.op === "start" && req.effort !== undefined && { effort: req.effort }),
      mode: a.mode,
      handled: [],
      pendingTurns: [],
      running: false,
    };
    this.requireDispatch(generation);
    this.trees.claim(a);
    let cwd: string;
    try {
      cwd = admittedDirectory(a, meta.cwd, this.home, !meta.driverCwd);
      if (meta.driverCwd !== undefined && meta.driverCwd !== cwd)
        throw Error("Stored session directory differs from admission.");
    } catch {
      this.trees.fence(a, "failed");
      await this.trees.finish(a);
      throw new LaunchError("The project directory is unavailable.", "invalid_cwd");
    }
    meta.mode = a.mode;
    meta.running = true;
    meta.pendingTurns = [{ treeId: a.treeId, turnId: req.messageId }];
    meta.handled = [...meta.handled, { messageId: req.messageId, work: targetOf(a) }].slice(
      -HANDLED_MAX,
    );
    const live: Live = {
      meta,
      driver: this.registry.create(meta.kind, (e, turnId) => this.onDriverEvent(live, e, turnId)),
      binding: a,
      chain: Promise.resolve(),
      requests: new Map(),
    };
    this.live.set(id, live);
    const checkTurn = this.guard(live, a, generation, req.messageId);
    const opts: DriverSessionOptions = {
      initiator: a.initiator,
      ...(meta.driverCwd !== undefined && { storedCwd: meta.driverCwd }),
      conversationId: id,
      cwd,
      mode: a.mode,
      checkTurn,
      ...(meta.model !== undefined && { model: meta.model }),
      ...(meta.effort !== undefined && { effort: meta.effort }),
      launch: {
        mapping: (kind, id) => {
          if (kind !== a.agent || id !== mapping.id) throw Error("Wrong agent or mode.");
          return mapping;
        },
        persist: async (session) => {
          this.check(live, a, generation);
          if (session.cwd !== cwd) throw Error("Session directory differs from admission.");
          meta.driverSessionId = session.sessionId;
          meta.driverCwd = cwd;
          if (session.version !== undefined) meta.driverVersion = session.version;
          await this.store.write(meta);
          this.check(live, a, generation);
        },
        claim: () => this.check(live, a, generation),
        record: (child) => {
          // The helper waits for durable registration before opening the launch gate.
          this.check(live, a, generation);
          recordProcess(child, (processes) => {
            if (live.revoked) return;
            try {
              const leader = processes[0];
              if (!leader) throw Error("Missing agent group.");
              this.trees.update(a, { processes, group: { pgid: leader[0], start: leader[1] } });
              this.assertLive(live);
            } catch (e) {
              this.retire(live, "failed");
              throw e;
            }
          });
          this.check(live, a, generation);
        },
        exited: (reason) => {
          live.processExited = true;
          this.retire(live, reason);
        },
      },
    };
    try {
      await this.exclusive(live, async () => {
        await this.store.write(meta);
        await this.emitState(id, "running");
        this.check(live, a, generation);
        if (existing) {
          if (!meta.driverSessionId || !(await live.driver.resume(meta.driverSessionId, opts)))
            throw new LaunchError(RESUME_FAILED_MESSAGE, "resume_failed");
          this.check(live, a, generation);
          await live.driver.send(req.text, false, { messageId: req.messageId, checkTurn });
        } else await live.driver.start({ ...opts, text: req.text, messageId: req.messageId });
      });
    } catch (e) {
      if (!live.revoked) {
        try {
          await this.exclusive(live, () =>
            this.failTurn(live, req.messageId, e, existing ? "resume_failed" : "start_failed"),
          );
        } finally {
          live.endReason ??= "failed";
          await this.terminate(live, "interrupted");
        }
        if (!existing) await this.store.remove(id);
      }
      throw reported(e);
    }
  }

  private guard(live: Live, a: ServiceAdmission, generation: string, id: string) {
    return () => {
      this.check(live, a, generation);
      if (a.action.kind === "answer" || a.action.messageId !== id) throw Error("Wrong turn.");
      live.activeTurnId = id;
    };
  }

  private async answer(
    req: Extract<AgentRequest, { op: "answer" }>,
    a: ServiceAdmission,
    generation: string,
  ) {
    const live = this.live.get(req.conversationId);
    if (!live || live.revoked || !sameTree(live.binding, a)) throw new TreeGone();
    await this.exclusive(live, async () => {
      if (live.revoked) throw new TreeGone();
      this.check(live, a, generation);
      const { action } = a;
      const pending = live.meta.openRequests?.find((r) => r.requestId === req.requestId);
      const original = live.requests.get(req.requestId);
      if (!pending || !original || pending.turnId !== live.activeTurnId) throw requestClosed();
      if (
        a.initiator !== "person" ||
        action.kind !== "answer" ||
        action.turnId !== pending.turnId ||
        action.requestId !== req.requestId ||
        action.optionId !== req.optionId ||
        (action.route === "im" && action.decision !== "deny") ||
        !pending.options.some((o) => o.id === req.optionId && o.decision === action.decision)
      )
        throw Error("Answer does not match the pending option.");
      this.requireDispatch(generation);
      if (!(await live.driver.answer(original.requestId, req.optionId))) throw requestClosed();
      live.requests.delete(req.requestId);
      live.meta.openRequests = (live.meta.openRequests ?? []).filter((r) => r !== pending);
      await this.store.write(live.meta);
      await this.emitState(req.conversationId, "running");
    });
  }

  async control(c: ServiceControlEnvelope): Promise<TreeStop> {
    const work = targetOf(c);
    const live = [...this.live.values()].find((l) => sameTree(l.binding, work));
    // An incoming placement cannot have accepted a tree before installation.
    if (!this.trees.awaitingInstallation(work)) {
      if (live) {
        live.endReason ??= "interrupted";
        await this.terminate(live, "interrupted");
      } else {
        this.trees.fence(work);
        await this.trees.confirm(work);
        await this.trees.finish(work);
      }
    }
    return this.trees.acknowledgeStop(work);
  }

  private retire(live: Live, reason: EndReason = "interrupted") {
    live.endReason ??= reason;
    void this.terminate(live, "interrupted").catch(() =>
      this.log("Could not confirm agent tree exit."),
    );
  }

  private async terminate(live: Live, reason: "cancelled" | "interrupted") {
    if (live.stopping) return live.stopping;
    live.revoked = true;
    live.endReason ??= "interrupted";
    clearTimeout(live.timer);
    const id = live.meta.conversationId;
    this.deltas.drop(id);
    live.stopping = (async () => {
      // Even a failed journal write must stop execution. Never acknowledge it as durable.
      try {
        this.trees.fence(live.binding, live.endReason);
      } finally {
        await live.driver.stop();
      }
      await this.trees.confirm(live.binding);
      await this.exclusive(live, async () => {
        if (this.closed) return;
        await this.closeRequests(live, reason === "cancelled" ? "cancelled" : "stopped");
        for (const { turnId } of [...live.meta.pendingTurns])
          await this.endTurn(
            live,
            {
              type: "turn",
              state: "failed",
              code:
                !live.processExited && live.endReason === "interrupted"
                  ? "stopped"
                  : "process_exited",
            },
            turnId,
          );
        await this.trees.finish(live.binding);
      });
      this.live.delete(id);
    })().catch((e: unknown) => {
      delete live.stopping;
      if (!this.closed) {
        live.retryMs = Math.min(30000, (live.retryMs ?? 250) * 2);
        live.timer = setTimeout(() => this.retire(live), live.retryMs);
        live.timer.unref();
      }
      throw e;
    });
    return live.stopping;
  }

  /** Runs `fn` after the calls and driver events queued before it. */
  private exclusive<T>(live: Live, fn: () => Promise<T>): Promise<T> {
    const run = live.chain.then(fn, fn);
    live.chain = run.catch(() => undefined);
    return run;
  }

  private onDriverEvent(live: Live, e: DriverEvent, turnId?: string): void {
    if (live.revoked) return;
    if (e.type === "delta") {
      // live text, best effort: coalesced and never queued behind (or ahead of) durable events
      if (!this.closed) this.deltas.offer(live.meta.conversationId, e.messageId, e.text);
      return;
    }
    // the whole text goes out durably now: what still waits of its partial text is stale
    if (e.type === "message") this.deltas.drop(live.meta.conversationId, e.messageId);
    if (e.type === "turn" && live.activeTurnId === turnId) delete live.activeTurnId;
    void this.exclusive(live, async () => {
      if (
        this.closed ||
        (live.revoked && e.type !== "turn" && e.type !== "session" && e.type !== "notice")
      )
        return;
      switch (e.type) {
        case "session":
          live.meta.driverSessionId = e.sessionId;
          await this.store.write(live.meta);
          return;
        case "turn":
          if (turnId) await this.endTurn(live, e, turnId);
          return;
        case "request": {
          if (!turnId || turnId !== live.activeTurnId) return;
          const events = toExternalEvents(e, { treeId: live.binding.treeId, turnId });
          for (const event of events) {
            if (event.type !== "external_request") continue;
            const { requestId, options } = event.payload;
            live.requests.set(requestId, e);

            live.meta.openRequests = [
              ...(live.meta.openRequests ?? []).filter((r) => r.requestId !== requestId),
              {
                requestId,
                turnId,
                options: options.flatMap((o) =>
                  o.answer ? [{ id: o.id, decision: o.answer.decision }] : [],
                ),
              },
            ];
            if (live.meta.openRequests.length > OPEN_REQUESTS_MAX) {
              const dropped = live.meta.openRequests.shift();
              if (dropped) live.requests.delete(dropped.requestId);
            }
          }
          await this.store.write(live.meta);
          await this.emitExternal(live.meta.conversationId, events);
          await this.emitState(live.meta.conversationId, "waiting");
          return;
        }
        default:
          await this.emitExternal(live.meta.conversationId, toExternalEvents(e));
      }
    }).catch((err: unknown) => this.log(`driver event: ${String(err)}`));
  }

  private async endTurn(
    live: Live,
    e: Extract<DriverEvent, { type: "turn" }>,
    turnId: string,
  ): Promise<void> {
    const pending = live.meta.pendingTurns;
    const index = pending.findIndex((t) => t.turnId === turnId && t.treeId === live.binding.treeId);
    if (index < 0) return;
    if (live.activeTurnId === turnId) delete live.activeTurnId;
    this.deltas.drop(live.meta.conversationId);
    await this.closeRequests(
      live,
      e.cancelled ? "cancelled" : "turn_ended",
      this.takeOpen(live, turnId),
    );
    await this.emitExternal(
      live.meta.conversationId,
      toExternalEvents(e, { treeId: live.binding.treeId, turnId }),
    );
    pending.splice(index, 1);
    live.meta.running = pending.length > 0;
    await this.store.write(live.meta);
    if (!live.meta.running) await this.emitState(live.meta.conversationId, "idle");
  }

  private async failTurn(
    live: Live,
    turnId: string,
    cause: unknown,
    fallback: ExternalTurnFailureCode = "other",
  ): Promise<void> {
    await this.endTurn(
      live,
      {
        type: "turn",
        state: "failed",
        ...failureFields(cause, fallback),
      },
      turnId,
    );
  }

  private async emitExternal(conversationId: string, events: ExternalEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.store.appendEvents(conversationId, events).catch((e: unknown) => {
      this.log(`events.jsonl: ${String(e)}`);
    });
    await this.emitter.emitEvents(conversationId, events);
  }

  private emitState(conversationId: string, state: ExternalConversationState): Promise<void> {
    return this.emitter.emit({ conversationId, state });
  }
}
