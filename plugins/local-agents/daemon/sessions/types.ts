// Shared types, constants, error helpers, and live-session primitives for the session manager.

import type {
  AnswerDecision,
  ExternalEvent,
  ExternalRequestCloseReason,
  ExternalReview,
  ServiceAdmission,
  TreeStop,
} from "@capybara-hq/plugin-sdk";
import type { DeltaCoalescer, EventEmitter, TreeEnded } from "../events.js";
import type { AgentKind, AgentRegistry, Driver } from "../protocol.js";
import type { TreeStore } from "../trees.js";
import type { ReplyFragments } from "./reply-fragments.js";

/** The longest conversation id a session is kept for (it names a directory). */
export const MAX_CONVERSATION_ID = 160;

// Per-conversation recent receipt cache. A miss proves nothing about acceptance.
// The kernel must never redispatch accepted or uncertain messages, even past this
// window or after replacement. Tree and placement fences apply independently.
export const HANDLED_MAX = 100;

export class TreeGone extends Error {
  constructor() {
    super("The local agent process has stopped.");
  }
}

export type Receipt = { messageId: string; work: TreeStop };
export type DispatchResult = undefined | "already_handled";
export type EndReason = TreeEnded["payload"]["reason"];

export interface OpenRequest {
  requestId: string;
  turnId: string;
  options: { id: string; decision: AnswerDecision }[];
}

/** In-memory live request bound to an active driver callback. Never reconstructed from meta.json. */
export interface LiveRequest {
  requestId: string;
  driverRequestId: string;
  turnId: string;
  options: readonly { id: string; decision: AnswerDecision }[];
  review?: ExternalReview;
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

export interface Live {
  meta: SessionMeta;
  driver: Driver;
  /** Driver events and the calls that change a session run one after another. */
  chain: Promise<unknown>;
  binding: ServiceAdmission;
  readonly launchCwd: string;
  launched?: boolean;
  settled?: boolean;
  /** Count before enqueueing a session event. A failed write never releases its slot. */
  unconfirmedIdentities: number;
  requests: Map<string, LiveRequest>;
  revoked?: boolean;
  stopping?: Promise<void>;
  endReason?: EndReason;
  processExited?: boolean;
  retryMs?: number;
  timer?: NodeJS.Timeout;
  activeTurnId?: string;
  /** Exists only through the original person launch. Never recovered from the journal. */
  reply?: ReplyFragments;
}

export interface SessionStoreHandle {
  readonly stateDir: string;
  dir(conversationId: string): string;
  write(meta: SessionMeta): Promise<void>;
  matches(meta: SessionMeta): Promise<boolean>;
  read(conversationId: string): Promise<SessionMeta | undefined>;
  list(): Promise<SessionMeta[]>;
  appendEvents(conversationId: string, events: ExternalEvent[]): Promise<void>;
  remove(conversationId: string): Promise<void>;
}

export interface SessionContext {
  verifyingCatalog?: boolean;
  verifyingResume?: boolean;
  observationChanged?(live: Live): void;
  readonly live: Map<string, Live>;
  readonly store: SessionStoreHandle;
  readonly emitter: EventEmitter;
  readonly registry: AgentRegistry;
  readonly trees: TreeStore;
  readonly home: string;
  readonly log: (message: string) => void;
  readonly deltas: DeltaCoalescer;
  readonly now?: () => number;
  isClosed(): boolean;
  dispatchGeneration(): string | undefined;
}

/** The `external_request_closed` events of `ids`. */
export function closeEvents(ids: string[], reason: ExternalRequestCloseReason): ExternalEvent[] {
  return ids.map((requestId) => ({
    type: "external_request_closed",
    payload: { requestId, reason },
  }));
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

/** Runs `fn` after the calls and driver events queued before it. */
export function exclusive<T>(live: Live, fn: () => Promise<T>): Promise<T> {
  const run = live.chain.then(fn, fn);
  live.chain = run.catch(() => undefined);
  return run;
}

/**
 * Takes the session's open requests out of its record (the caller closes them): every one, or
 * only those raised by `turnId`.
 */
export function takeOpen(live: Live, turnId?: string): string[] {
  const open = live.meta.openRequests ?? [];
  live.meta.openRequests = open.filter((r) => turnId !== undefined && r.turnId !== turnId);
  const closed = open.filter((r) => !live.meta.openRequests?.includes(r)).map((r) => r.requestId);
  for (const id of closed) live.requests.delete(id);
  return closed;
}
