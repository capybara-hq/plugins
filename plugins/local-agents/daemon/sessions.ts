// Sessions: one per conversation, each with a directory under the state directory (`meta.json`
// and the append-only `events.jsonl`) and, while it is in use, a driver process. The manager turns
// what a driver reports into external events in order, keeps the running flag the roll check reads,
// and picks up after a restart of the daemon.

import { homedir } from "node:os";
import type { ServiceAdmission, ServiceControlEnvelope, TreeStop } from "@capybara-hq/plugin-sdk";
import { DeltaCoalescer, type EventEmitter } from "./events.js";
import type { AgentKind, AgentRegistry, AgentRequest, DriverObservation } from "./protocol.js";
import { executeRequest } from "./sessions/dispatch.js";
import { readDispatchGeneration } from "./sessions/guards.js";
import { closeAllSessions, controlTree, recoverSessions } from "./sessions/lifecycle.js";
import { type ReadRequest, sessionRead } from "./sessions/session-read.js";
import { SessionStore } from "./sessions/store.js";
import {
  type DispatchResult,
  isReported,
  isRequestClosed,
  type Live,
  MAX_CONVERSATION_ID,
  NOT_FOUND_MESSAGE,
  type OpenRequest,
  REQUEST_CLOSED_MESSAGE,
  RESUME_FAILED_MESSAGE,
  reported,
  requestClosed,
  type SessionContext,
  type SessionMeta,
  TreeGone,
} from "./sessions/types.js";
import { TreeStore } from "./trees.js";

export {
  isReported,
  isRequestClosed,
  MAX_CONVERSATION_ID,
  NOT_FOUND_MESSAGE,
  type OpenRequest,
  REQUEST_CLOSED_MESSAGE,
  RESUME_FAILED_MESSAGE,
  reported,
  requestClosed,
  type SessionMeta,
  SessionStore,
  TreeGone,
};

// Enable a driver only after verifying its readiness and exit on a real device.
const VERIFIED_DRIVERS: ReadonlySet<AgentKind> = new Set();

function liveState(live: Live): DriverObservation | undefined {
  if (live.revoked || live.stopping || live.endReason || live.processExited || live.requests.size)
    return undefined;
  try {
    return live.driver.observe?.();
  } catch {
    return undefined;
  }
}

export interface SessionManagerOptions {
  store: SessionStore;
  placementId?: string | undefined;

  emitter: EventEmitter;
  registry: AgentRegistry;
  /** The home directory free mode runs in (default the person's own). */
  home?: string;
  now?: () => number;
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
  private readonly ctx: SessionContext;

  /** Set when the daemon exits: nothing more is written. */
  private closed = false;
  private readonly calls = new Map<string, Promise<DispatchResult>>();
  private dispatchClosed = false;

  private readonly launchPlacement: string | undefined;
  sessionRead(r: ReadRequest, signal: AbortSignal, remaining: () => number) {
    return sessionRead(
      this.ctx,
      r,
      signal,
      remaining,
      () =>
        !this.closed &&
        !this.dispatchClosed &&
        !!this.launchPlacement &&
        this.launchPlacement === r.placementId &&
        !this.calls.has(r.conversationId) &&
        !signal.aborted &&
        Date.now() < r.expiresAt &&
        remaining() > 0,
    );
  }

  constructor(opts: SessionManagerOptions) {
    this.launchPlacement = opts.placementId;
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
    this.ctx = {
      live: this.live,
      store: this.store,
      emitter: this.emitter,
      registry: this.registry,
      trees: this.trees,
      home: this.home,
      log: this.log,
      deltas: this.deltas,
      ...(opts.now !== undefined && { now: opts.now }),
      isClosed: () => this.closed,
      dispatchGeneration: () => this.dispatchGeneration(),
    };
  }

  /**
   * The daemon exits: every agent process ends and what the drivers still report is dropped (a
   * turn that was running is reported as interrupted by the next daemon's `recover`).
   */
  async close(): Promise<void> {
    this.closed = true;
    await closeAllSessions(this.ctx);
  }

  /** Sample the challenged subset in one pass without opening the store or checking the filesystem. */
  observe(
    placementId: string,
    treeIds: ReadonlySet<string>,
    verified: ReadonlySet<AgentKind> = VERIFIED_DRIVERS,
  ): Map<string, DriverObservation> {
    const result = new Map<string, DriverObservation>();
    if (this.closed || this.dispatchClosed || !placementId || !treeIds.size || !verified.size)
      return result;
    const seen = new Set<string>();
    for (const live of this.live.values()) {
      const binding = live.binding;
      if (
        binding.placementId !== placementId ||
        binding.service !== "local-agents.agents" ||
        !treeIds.has(binding.treeId)
      )
        continue;
      if (seen.has(binding.treeId)) {
        result.delete(binding.treeId);
        continue;
      }
      seen.add(binding.treeId);
      if (!verified.has(live.meta.kind)) continue;
      const state = liveState(live);
      if (state) result.set(binding.treeId, state);
    }
    return result;
  }

  /** Signals never carry an observation across a challenge or driver boundary. */
  watchObservations(
    placementId: string,
    changed: (treeId: string, read: () => DriverObservation | undefined) => void,
    verified: ReadonlySet<AgentKind> = VERIFIED_DRIVERS,
  ) {
    if (!verified.size) return;
    this.ctx.observationChanged = (live) => {
      if (
        this.closed ||
        this.dispatchClosed ||
        live.binding.placementId !== placementId ||
        live.binding.service !== "local-agents.agents" ||
        this.live.get(live.meta.conversationId) !== live ||
        !verified.has(live.meta.kind)
      )
        return;
      try {
        changed(live.binding.treeId, () => liveState(live));
      } catch {
        // Observation loss must never change execution, decisions or stop processing.
      }
    };
  }

  /** The reason a restart now would lose a running turn, or undefined. */
  busyReason(): string | undefined {
    const n = [...this.live.values()].filter((s) => s.meta.running).length;
    if (n === 0) return undefined;
    return `${n} agent turn${n === 1 ? " is" : "s are"} running`;
  }

  /**
   * Close pending requests before recovery publishes any terminal notifications.
   */
  async recover(): Promise<void> {
    await recoverSessions(this.ctx);
  }

  invalidateDispatch(): void {
    this.dispatchClosed = true;
  }

  // The supervisor publishes this UUID only while dispatch is ready. Keep the
  // captured value on the request, never on the live tree that can outlast it.
  dispatchGeneration(): string | undefined {
    return readDispatchGeneration(this.store.stateDir, this.dispatchClosed);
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
      .then(() => executeRequest(this.ctx, req, a, generation))
      .finally(() => {
        if (this.calls.get(id) === run) this.calls.delete(id);
      });
    this.calls.set(id, run);
    return run;
  }

  control(c: ServiceControlEnvelope): Promise<TreeStop> {
    return controlTree(this.ctx, c);
  }
}
