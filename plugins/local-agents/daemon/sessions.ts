// Sessions: one per conversation, each with a directory under the state directory (`meta.json`
// and the append-only `events.jsonl`) and, while it is in use, a driver process. The manager turns
// what a driver reports into external events in order, keeps the running flag the roll check reads,
// and picks up after a restart of the daemon.

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExternalConversationState,
  ExternalEvent,
  ExternalRequestCloseReason,
  SignedApproval,
} from "@capybara-hq/plugin-sdk";
import { checkDirectory, SAFE_MODE } from "./drivers/base.js";
import { checkMode } from "./drivers/registry.js";
import { DeltaCoalescer, type EventEmitter, toExternalEvents } from "./events.js";
import type { AgentKind, AgentRegistry, AgentRequest, Driver, DriverEvent } from "./protocol.js";
import { needsSignature } from "./protocol.js";
import {
  authorize,
  NEED_SIGNATURE,
  reverify,
  StartSignatureRequired,
  startIntent,
} from "./verify.js";

/** The longest conversation id a session is kept for (it names a directory). */
export const MAX_CONVERSATION_ID = 160;

/** The last message ids a session remembers, so a retried call is a no-op. */
const HANDLED_MAX = 100;

/** A request sent and not yet answered or closed, with the turn of this process that raised it. */
export interface OpenRequest {
  requestId: string;
  turn: number;
  /** Only options the driver presented as non-granting may be answered unsigned. */
  unsigned?: string[];
}

/** Open requests a session keeps at most (a turn rarely has more than one). */
const OPEN_REQUESTS_MAX = 50;

/** The `external_request_closed` events of `ids`. */
function closeEvents(ids: string[], reason: ExternalRequestCloseReason): ExternalEvent[] {
  return ids.map((requestId) => ({
    type: "external_request_closed",
    payload: { requestId, reason },
  }));
}

export const RESTART_INTERRUPTED_MESSAGE =
  "The local agent service restarted while this turn was running, so the turn was interrupted.";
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
  mode?: string;
  /** Set only after machine verification. Pre-signing sessions lack this marker. */
  signed?: boolean;
  delegatedUntil?: number;
  delegation?: SignedApproval;
  /** The agent's own session id, set once the driver reports it. */
  driverSessionId?: string;
  /** A turn is running (written before the driver is called, cleared when the turn ends). */
  running: boolean;
  /** The last message ids handled, newest last. */
  handled: string[];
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

  constructor(stateDir: string) {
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
      return JSON.parse(
        await readFile(join(this.dir(conversationId), "meta.json"), "utf8"),
      ) as SessionMeta;
    } catch {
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
  deleted: boolean;
  requests: Map<string, Extract<DriverEvent, { type: "request" }>>;
  revoked?: boolean;
  cancelWatch?: () => void;
  /**
   * Turns asked for and not yet ended (a send queued behind a running turn, or one that
   * interrupts it, makes two): the session is idle only when none is left.
   */
  turns: number;
  /**
   * The turns of this process, numbered from 1: how many were asked for, how many ended, and the
   * one new requests belong to (an interrupting message's turn at once; a queued one once the
   * turns before it ended). Turn ends arrive in the order the turns were asked for.
   */
  asked: number;
  ended: number;
  current: number;
}

export interface SessionManagerOptions {
  store: SessionStore;
  eventSocketPath?: string | undefined;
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
  private readonly eventSocketPath: string | undefined;
  private readonly home: string;
  private readonly log: (message: string) => void;
  /** Partial text, coalesced and sent live (never through the durable outbox). */
  private readonly deltas: DeltaCoalescer;

  constructor(opts: SessionManagerOptions) {
    this.store = opts.store;
    this.emitter = opts.emitter;
    this.registry = opts.registry;
    this.eventSocketPath = opts.eventSocketPath;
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
    this.deltas.close();
    const lives = [...this.live.values()];
    for (const live of lives) live.cancelWatch?.();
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
   * After a restart: a turn that was running is over (its process died with the daemon), and the
   * requests it left open are closed as expired (no process holds them any more).
   */
  async recover(): Promise<void> {
    for (const meta of await this.store.list()) {
      const open = meta.openRequests ?? [];
      if (!meta.running && open.length === 0) continue;
      const wasRunning = meta.running;
      meta.running = false;
      meta.openRequests = [];
      await this.store.write(meta);
      await this.emitExternal(meta.conversationId, [
        ...closeEvents(
          open.map((r) => r.requestId),
          "expired",
        ),
        ...(wasRunning
          ? [
              {
                type: "external_turn",
                payload: { state: "failed", error: RESTART_INTERRUPTED_MESSAGE },
              } as const,
            ]
          : []),
      ]);
      if (wasRunning) await this.emitState(meta.conversationId, "idle");
    }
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
  private takeOpen(live: Live, upTo = Number.POSITIVE_INFINITY): string[] {
    const open = live.meta.openRequests ?? [];
    live.meta.openRequests = open.filter((r) => r.turn > upTo);
    const closed = open.filter((r) => r.turn <= upTo).map((r) => r.requestId);
    for (const id of closed) live.requests.delete(id);
    return closed;
  }

  async handle(req: Extract<AgentRequest, { conversationId: string }>): Promise<void> {
    switch (req.op) {
      case "start":
        return this.start(req);
      case "send":
        return this.send(req);
      case "answer":
        return this.answer(req);
      case "stop":
        return this.stop(req.conversationId);
      case "delete":
        return this.delete(req.conversationId);
    }
  }

  /**
   * A start in flight: a retry of it (same message id) joins it instead of making a second
   * driver; a start with another message id waits for it, then is that conversation's next
   * message (or its start, when the one in flight failed).
   */
  private readonly starting = new Map<string, { messageId: string; run: Promise<void> }>();

  private start(req: Extract<AgentRequest, { op: "start" }>): Promise<void> {
    const joined = this.starting.get(req.conversationId);
    if (joined !== undefined) {
      if (joined.messageId === req.messageId) return joined.run;
      return joined.run.catch(() => undefined).then(() => this.start(req));
    }
    const run = this.startOnce(req).finally(() => this.starting.delete(req.conversationId));
    this.starting.set(req.conversationId, { messageId: req.messageId, run });
    return run;
  }

  private async startOnce(req: Extract<AgentRequest, { op: "start" }>): Promise<void> {
    const existing =
      this.live.get(req.conversationId)?.meta ?? (await this.store.read(req.conversationId));
    if (existing !== undefined) {
      // the id is recorded only once the driver accepted the start: a retry after success is a no-op
      if (existing.handled.includes(req.messageId)) return;
      // an earlier start was taken but its caller never learned it (the reply was lost): this
      // start carries the conversation's next message
      return this.send({
        op: "send",
        conversationId: req.conversationId,
        text: req.text,
        messageId: req.messageId,
        interrupt: false,
      });
    }
    const mode = req.mode ?? SAFE_MODE[req.kind];
    checkMode(req.kind, mode);
    req = { ...req, mode };
    const protectedStart = needsSignature(mode) || req.initiator === "agent";
    const intent = protectedStart
      ? await startIntent(this.store.dir(req.conversationId), req)
      : undefined;
    const grant = protectedStart
      ? await authorize(this.eventSocketPath, req, this.home).catch(async (error) => {
          await intent?.clear();
          if (req.initiator !== "agent") throw new StartSignatureRequired(NEED_SIGNATURE);
          throw error;
        })
      : {};
    const meta: SessionMeta = {
      conversationId: req.conversationId,
      kind: req.kind,
      cwd: req.cwd,
      ...grant,
      ...(req.model !== undefined && { model: req.model }),
      ...(req.effort !== undefined && { effort: req.effort }),
      ...(req.mode !== undefined && { mode: req.mode }),
      running: true,
      handled: [],
    };
    checkDirectory(meta.cwd ?? this.home);
    await this.store.write(meta);
    await intent?.clear();
    const live = this.open(
      meta,
      this.registry.create(req.kind, (e) => this.onDriverEvent(live, e)),
    );
    await this.emitState(meta.conversationId, "running");
    live.turns = 1;
    live.asked = 1;
    live.current = 1;
    await this.exclusive(live, async () => {
      try {
        this.watch(live);
        this.checkLive(live);
        await live.driver.start({
          beforeQueuedTurn: () => this.admitTurn(live),
          conversationId: meta.conversationId,
          cwd: meta.cwd ?? this.home,
          ...(req.model !== undefined && { model: req.model }),
          ...(req.effort !== undefined && { effort: req.effort }),
          ...(req.mode !== undefined && { mode: req.mode }),
          text: req.text,
          messageId: req.messageId,
        });
      } catch (e) {
        // the session never began: forget it, so a retry of the same start starts again
        live.cancelWatch?.();
        live.deleted = true;
        this.live.delete(meta.conversationId);
        await live.driver.stop().catch(() => undefined);
        await this.store.remove(meta.conversationId);
        await this.emitExternal(meta.conversationId, [
          {
            type: "external_turn",
            payload: { state: "failed", error: e instanceof Error ? e.message : String(e) },
          },
        ]);
        await this.emitState(meta.conversationId, "idle");
        throw reported(e);
      }
      meta.handled = [req.messageId];
      await this.store.write(meta);
    });
  }

  private async send(req: Extract<AgentRequest, { op: "send" }>): Promise<void> {
    const live = await this.ensure(req.conversationId);
    await this.exclusive(live, async () => {
      if (live.meta.handled.includes(req.messageId)) return;
      await this.admitTurn(live);
      live.meta.handled = [...live.meta.handled, req.messageId].slice(-HANDLED_MAX);
      live.meta.running = true;
      const idle = live.turns === 0;
      live.turns += 1;
      live.asked += 1;
      // an interrupting message's turn, or one with nothing before it, runs now
      if (req.interrupt || idle) live.current = live.asked;
      await this.store.write(live.meta);
      // an interrupt ends the running turn: what it asked is answered by the new message
      if (req.interrupt) await this.closeRequests(live, "superseded");
      await this.emitState(live.meta.conversationId, "running");
      try {
        this.watch(live);
        this.checkLive(live);
        await live.driver.send(req.text, req.interrupt);
      } catch (e) {
        await this.failTurn(live, e);
        throw reported(e);
      }
    });
  }

  /**
   * Passes the person's answer to the agent that asked. A request lives only in its running agent
   * process: a session that is not running here (stopped, restarted) holds none, so it is never
   * resumed for an answer. An answer no agent waits for is refused ({@link requestClosed}) and
   * changes nothing; the state goes back to `running` only when the agent took the answer.
   */
  private async answer(req: Extract<AgentRequest, { op: "answer" }>): Promise<void> {
    const live = this.live.get(req.conversationId);
    if (live === undefined) {
      if ((await this.store.read(req.conversationId)) === undefined)
        throw new Error(NOT_FOUND_MESSAGE);
      throw requestClosed();
    }
    await this.exclusive(live, async () => {
      if (live.deleted) throw requestClosed();
      const pending = live.meta.openRequests?.find((r) => r.requestId === req.requestId);
      const original = live.requests.get(req.requestId);
      if (!pending || !original) throw requestClosed();
      if (!pending.unsigned?.includes(req.optionId)) {
        await this.admitTurn(live);
        try {
          await authorize(this.eventSocketPath, req, this.home);
        } catch (error) {
          // The kernel has already resolved the old card. Bind a fresh signing ask to
          // the same waiting CLI request without letting an old answer resolve it.
          live.requests.delete(req.requestId);
          pending.requestId = randomUUID();
          live.requests.set(pending.requestId, original);
          await this.store.write(live.meta);
          await this.emitExternal(
            req.conversationId,
            toExternalEvents({ ...original, requestId: pending.requestId }, live.meta.kind),
          );
          throw error;
        }
      }
      this.checkLive(live);
      if (!(await live.driver.answer(original.requestId, req.optionId))) throw requestClosed();
      live.requests.delete(req.requestId);
      const open = live.meta.openRequests ?? [];
      if (open.some((r) => r.requestId === req.requestId)) {
        live.meta.openRequests = open.filter((r) => r.requestId !== req.requestId);
        await this.store.write(live.meta);
      }
      await this.emitState(live.meta.conversationId, "running");
    });
  }

  private async stop(conversationId: string): Promise<void> {
    const live = this.live.get(conversationId);
    if (live === undefined) {
      if ((await this.store.read(conversationId)) === undefined) throw new Error(NOT_FOUND_MESSAGE);
      return; // stored but not running: nothing to stop
    }
    // taken before the driver stops: a turn end it may still report closes nothing as expired
    const open = this.takeOpen(live);
    live.cancelWatch?.();
    await live.driver.stop();
    this.deltas.drop(conversationId);
    await this.exclusive(live, async () => {
      await this.closeRequests(live, "cancelled", open);
      if (!live.meta.running) return;
      // a stopped driver reports nothing more: the turns are over once it is stopped
      live.turns = 1;
      live.ended = live.asked - 1;
      await this.endTurn(live, { type: "turn", state: "ended" });
    });
  }

  /** Ends the session and removes its directory; a session that is not there is no error. */
  private async delete(conversationId: string): Promise<void> {
    this.deltas.drop(conversationId);
    const live = this.live.get(conversationId);
    if (live !== undefined) {
      live.cancelWatch?.();
      live.deleted = true;
      this.live.delete(conversationId);
      await live.driver.stop().catch((e: unknown) => this.log(`stop on delete: ${String(e)}`));
      await live.chain.catch(() => undefined);
    }
    await this.store.remove(conversationId);
  }

  /** The live session of a stored conversation, resumed from its driver session when needed. */
  private readonly resuming = new Map<string, Promise<Live>>();

  private ensure(conversationId: string): Promise<Live> {
    const known = this.live.get(conversationId);
    if (known !== undefined) return Promise.resolve(known);
    // concurrent calls share one resume, and none sees the driver before it is resumed
    const joined = this.resuming.get(conversationId);
    if (joined !== undefined) return joined;
    const run = this.resume(conversationId).finally(() => this.resuming.delete(conversationId));
    this.resuming.set(conversationId, run);
    return run;
  }

  // The verify socket has no revocation push. Poll while the process exists and
  // enforce the local deadline independently, even if the verifier stalls.
  private watch(live: Live) {
    const until = live.meta.delegatedUntil;
    if (until === undefined || live.cancelWatch || live.revoked) return;
    let cancelled = false;
    let deadline: NodeJS.Timeout;
    let poll: NodeJS.Timeout;
    const expire = () => {
      const left = until - Date.now();
      if (left <= 0) {
        void this.invalidate(live);
        return;
      }
      deadline = setTimeout(expire, Math.min(left, 2_147_483_647));
      deadline.unref();
    };
    const check = async () => {
      try {
        await this.admitTurn(live);
      } catch {
        return;
      }
      if (!cancelled) schedule();
    };
    const schedule = () => {
      poll = setTimeout(check, 5000);
      poll.unref();
    };
    live.cancelWatch = () => {
      cancelled = true;
      clearTimeout(deadline);
      clearTimeout(poll);
      delete live.cancelWatch;
    };
    schedule();
    expire();
  }

  // A deadline or a background revocation check can fire during any awaited operation.
  private checkLive(live: Live) {
    if (live.revoked || this.closed || live.deleted) throw Error(NEED_SIGNATURE);
    this.checkSession(live.meta);
  }

  private async admitTurn(live: Live) {
    try {
      this.checkLive(live);
      if (live.meta.delegation) await reverify(this.eventSocketPath, live.meta.delegation);
      this.checkLive(live);
    } catch (error) {
      await this.invalidate(live);
      throw error;
    }
  }

  private async invalidate(live: Live) {
    if (live.revoked || live.deleted || this.closed) return;
    live.revoked = true;
    live.cancelWatch?.();
    this.deltas.drop(live.meta.conversationId);
    // stop() clears the driver's queue synchronously, before waiting for the process tree.
    await live.driver
      .stop()
      .catch((error: unknown) => this.log(`stop on revocation: ${String(error)}`));
    // A caller can already hold the session lock.
    void this.exclusive(live, async () => {
      if (live.deleted || this.closed) return;
      await this.closeRequests(live, "expired");
      if (!live.meta.running) return;
      live.turns = 1;
      live.ended = live.asked - 1;
      await this.failTurn(
        live,
        Error("The delegation expired or was revoked. Start a new conversation."),
      );
    }).catch((e: unknown) => this.log(`end revoked session: ${String(e)}`));
  }

  private checkSession(meta: SessionMeta) {
    if (
      (needsSignature(meta.mode) && !meta.signed) ||
      (meta.delegatedUntil !== undefined && (!meta.delegation || meta.delegatedUntil <= Date.now()))
    )
      throw Error(NEED_SIGNATURE);
  }

  private async resume(conversationId: string): Promise<Live> {
    const meta = await this.store.read(conversationId);
    if (meta === undefined) throw new Error(NOT_FOUND_MESSAGE);
    this.checkSession(meta);
    meta.mode ??= SAFE_MODE[meta.kind];
    checkMode(meta.kind, meta.mode);
    checkDirectory(meta.cwd ?? this.home);
    const live: Live = {
      meta,
      driver: this.registry.create(meta.kind, (e) => this.onDriverEvent(live, e)),
      chain: Promise.resolve(),
      deleted: false,
      requests: new Map(),
      turns: 0,
      asked: 0,
      ended: 0,
      current: 0,
    };
    await this.admitTurn(live);
    this.watch(live);
    this.checkLive(live);
    const resumed =
      meta.driverSessionId === undefined
        ? false
        : await live.driver.resume(meta.driverSessionId, {
            beforeQueuedTurn: () => this.admitTurn(live),
            conversationId,
            cwd: meta.cwd ?? this.home,
            ...(meta.model !== undefined && { model: meta.model }),
            ...(meta.effort !== undefined && { effort: meta.effort }),
            ...(meta.mode !== undefined && { mode: meta.mode }),
          });
    if (!resumed || live.revoked) {
      live.cancelWatch?.();
      await this.emitExternal(conversationId, [
        { type: "external_turn", payload: { state: "failed", error: RESUME_FAILED_MESSAGE } },
      ]);
      throw reported(new Error(RESUME_FAILED_MESSAGE));
    }
    this.live.set(conversationId, live);
    return live;
  }

  private open(meta: SessionMeta, driver: Driver): Live {
    const live: Live = {
      meta,
      driver,
      chain: Promise.resolve(),
      deleted: false,
      requests: new Map(),
      turns: 0,
      asked: 0,
      ended: 0,
      current: 0,
    };
    this.live.set(meta.conversationId, live);
    return live;
  }

  /** Runs `fn` after the calls and driver events queued before it. */
  private exclusive<T>(live: Live, fn: () => Promise<T>): Promise<T> {
    const run = live.chain.then(fn, fn);
    live.chain = run.catch(() => undefined);
    return run;
  }

  private onDriverEvent(live: Live, e: DriverEvent): void {
    if (live.revoked) return;
    if (e.type === "delta") {
      // live text, best effort: coalesced and never queued behind (or ahead of) durable events
      if (!live.deleted && !this.closed)
        this.deltas.offer(live.meta.conversationId, e.messageId, e.text);
      return;
    }
    // the whole text goes out durably now: what still waits of its partial text is stale
    if (e.type === "message") this.deltas.drop(live.meta.conversationId, e.messageId);
    void this.exclusive(live, async () => {
      if (live.deleted || this.closed || live.revoked) return;
      switch (e.type) {
        case "session":
          live.meta.driverSessionId = e.sessionId;
          await this.store.write(live.meta);
          return;
        case "turn":
          await this.endTurn(live, e);
          return;
        case "request": {
          const events = toExternalEvents(e, live.meta.kind);
          for (const event of events) {
            if (event.type !== "external_request") continue;
            const { requestId, options } = event.payload;
            live.requests.set(requestId, e);
            const unsigned = options.filter((o) => !o.signing).map((o) => o.id);
            live.meta.openRequests = [
              ...(live.meta.openRequests ?? []).filter((r) => r.requestId !== requestId),
              { requestId, turn: live.current, unsigned },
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

  private async endTurn(live: Live, e: Extract<DriverEvent, { type: "turn" }>): Promise<void> {
    this.deltas.drop(live.meta.conversationId);
    // a request lives only in its turn: one the ending turn left open can never be answered;
    // a later turn's (one that interrupted it) stays open
    const ending = ++live.ended;
    if (live.current <= ending) live.current = ending + 1;
    await this.closeRequests(live, "expired", this.takeOpen(live, ending));
    await this.emitExternal(live.meta.conversationId, toExternalEvents(e));
    live.turns = Math.max(0, live.turns - 1);
    // another turn asked for meanwhile still runs
    if (live.turns > 0) return;
    live.meta.running = false;
    await this.store.write(live.meta);
    await this.emitState(live.meta.conversationId, "idle");
  }

  private async failTurn(live: Live, cause: unknown): Promise<void> {
    await this.endTurn(live, {
      type: "turn",
      state: "failed",
      error: cause instanceof Error ? cause.message : String(cause),
    });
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
