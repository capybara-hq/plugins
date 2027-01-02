import { createHash } from "node:crypto";
import { EXTERNAL_EVENT_LIMITS, type ExternalReviewFailure } from "@capybara-hq/plugin-sdk";
import {
  createLiveApproval,
  freezeSnapshot,
  hasInvalidUnicodeOrNul,
  type LiveApprovalEntry,
} from "./approval-review.js";
import type { CodexAsk } from "./codex-protocol.js";
import type { JsonRpcPeer } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

export interface CodexNativeScope {
  readonly ok: boolean;
  readonly threadId?: string;
  readonly turnId?: string;
}

const LEGACY_APPROVAL_METHODS = new Set(["execCommandApproval", "applyPatchApproval"]);

/** Notification methods that must still invalidate reply proof if sent with an RPC ID. */
export const CODEX_NOTIFICATION_RPC_METHODS: ReadonlySet<string> = new Set([
  "error",
  "thread/started",
  "turn/started",
  "turn/completed",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
]);

/**
 * Extracts verified native thread/turn identifiers for a Codex server request.
 * Explicit `null` is treated identically to omitted; conflicting aliases or non-string values fail.
 */
export function extractCodexScope(method: string, params: Json): CodexNativeScope {
  const rawThread = params.threadId;
  const rawConv = params.conversationId;
  const rawTurn = params.turnId;

  const hasThread = rawThread !== undefined && rawThread !== null;
  const hasConv = rawConv !== undefined && rawConv !== null;
  const hasTurn = rawTurn !== undefined && rawTurn !== null;

  if (hasThread && typeof rawThread !== "string") return { ok: false };
  if (hasConv && typeof rawConv !== "string") return { ok: false };
  if (hasTurn && typeof rawTurn !== "string") return { ok: false };
  if (hasThread && hasConv && rawThread !== rawConv) return { ok: false };

  let threadId: string | undefined;
  if (LEGACY_APPROVAL_METHODS.has(method)) {
    if (hasConv) threadId = rawConv as string;
    else if (hasThread) threadId = rawThread as string;
  } else if (hasThread) {
    threadId = rawThread as string;
  }
  const turnId = hasTurn ? (rawTurn as string) : undefined;
  return {
    ok: true,
    ...(threadId !== undefined && { threadId }),
    ...(turnId !== undefined && { turnId }),
  };
}

/**
 * Total byte budget per turn for pending `fileChange` patches (1 MiB).
 * Single items > reviewBytes (64 KiB) can never produce a complete review and are rejected
 * immediately; 1 MiB holds >=16 max-size concurrent pending patches while bounding heap overhead.
 */
export const CODEX_FILE_CACHE_MAX_BYTES = 1024 * 1024;
/** Cap on tracked unretained item IDs before falling back to a turn-wide overflow flag. */
export const CODEX_UNRETAINED_IDS_MAX = 256;

export type CachedFileChangesLookup =
  | { kind: "none" }
  | { kind: "changes"; changes: readonly Json[] }
  | { kind: "lost"; reason: ExternalReviewFailure };

interface CachedFileChangeRecord {
  readonly changes: readonly Json[];
  readonly bytes: number;
  readonly hash: string;
}

function fileChangeKey(threadId: string, turnId: string, itemId: string): string {
  return JSON.stringify([threadId, turnId, itemId]);
}

function compareKey(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const record = obj(value);
  if (!record) return value;
  const entries = Object.entries(record)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareKey(a, b))
    .map(([k, v]) => [k, canonicalizeValue(v)] as const);
  return Object.fromEntries(entries);
}

function extractNormalizedChanges(item: Json):
  | {
      ok: true;
      changes: readonly Json[];
      bytes: number;
      hash: string;
    }
  | {
      ok: false;
      reason: ExternalReviewFailure;
    } {
  if (!Array.isArray(item.changes)) return { ok: false, reason: "capture_failed" };
  const normalized: Json[] = [];
  for (const raw of item.changes) {
    const entry = obj(raw);
    if (!entry) return { ok: false, reason: "capture_failed" };
    const picked: [string, unknown][] = [];
    for (const k of ["path", "kind", "diff"] as const) {
      if (entry[k] !== undefined) picked.push([k, entry[k]]);
    }
    normalized.push(Object.fromEntries(picked));
  }
  const frozen = freezeSnapshot(normalized);
  if (!frozen.ok || hasInvalidUnicodeOrNul(frozen.value)) {
    return { ok: false, reason: "capture_failed" };
  }
  let canonical: string;
  try {
    canonical = JSON.stringify(canonicalizeValue(frozen.value));
  } catch {
    return { ok: false, reason: "capture_failed" };
  }
  const bytes = Buffer.byteLength(canonical);
  if (bytes > EXTERNAL_EVENT_LIMITS.reviewBytes) return { ok: false, reason: "too_large" };
  const hash = createHash("sha256").update(canonical).digest("hex");
  return { ok: true, changes: frozen.value, bytes, hash };
}

/**
 * Per-turn byte-bounded cache of pending Codex `fileChange` patches (`path`, `kind`, `diff`).
 * Ignores `status`/key order on repeat; tracks unretained items so dropped patches fail closed.
 */
export class CodexFileChangeCache {
  private readonly entries = new Map<string, CachedFileChangeRecord>();
  private readonly unretained = new Map<string, ExternalReviewFailure>();
  private totalBytes = 0;
  private turnOverflowed = false;

  clear(): void {
    this.entries.clear();
    this.unretained.clear();
    this.totalBytes = 0;
    this.turnOverflowed = false;
  }

  complete(threadId: string, turnId: string, itemId: string): void {
    const key = fileChangeKey(threadId, turnId, itemId);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.unretained.delete(key);
  }

  private markUnretained(key: string, reason: ExternalReviewFailure): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    if (this.unretained.has(key) || this.unretained.size < CODEX_UNRETAINED_IDS_MAX) {
      this.unretained.set(key, reason);
    } else {
      this.turnOverflowed = true;
    }
  }

  /**
   * Records a `fileChange` item's changes. Returns `{ itemId, changed: true }` only when the
   * approval-relevant changes genuinely differ from a previously recorded state (or failed retention).
   */
  record(
    threadId: string,
    turnId: string,
    item: Json,
  ): { itemId: string; changed: boolean } | undefined {
    if (item.type !== "fileChange") return undefined;
    const itemId = str(item.id);
    if (!itemId) return undefined;
    const key = fileChangeKey(threadId, turnId, itemId);
    const prevEntry = this.entries.get(key);
    const prevUnretained = this.unretained.get(key);

    const parsed = extractNormalizedChanges(item);
    if (!parsed.ok) {
      this.markUnretained(key, parsed.reason);
      return { itemId, changed: prevEntry !== undefined || prevUnretained !== parsed.reason };
    }

    if (prevEntry && prevEntry.hash === parsed.hash) {
      return { itemId, changed: false };
    }

    const nextTotal = this.totalBytes - (prevEntry?.bytes ?? 0) + parsed.bytes;
    if (nextTotal > CODEX_FILE_CACHE_MAX_BYTES) {
      this.markUnretained(key, "too_large");
      return { itemId, changed: prevEntry !== undefined || prevUnretained !== "too_large" };
    }

    this.unretained.delete(key);
    this.totalBytes = nextTotal;
    this.entries.set(key, {
      changes: parsed.changes,
      bytes: parsed.bytes,
      hash: parsed.hash,
    });
    return { itemId, changed: prevEntry !== undefined || prevUnretained !== undefined };
  }

  lookup(
    threadId: string | undefined,
    turnId: string | undefined,
    itemId: string | undefined,
  ): CachedFileChangesLookup {
    if (!threadId || !turnId || !itemId) {
      return this.turnOverflowed ? { kind: "lost", reason: "capture_failed" } : { kind: "none" };
    }
    const key = fileChangeKey(threadId, turnId, itemId);
    const record = this.entries.get(key);
    if (record) return { kind: "changes", changes: record.changes };
    const lostReason = this.unretained.get(key);
    if (lostReason) return { kind: "lost", reason: lostReason };
    if (this.turnOverflowed) return { kind: "lost", reason: "capture_failed" };
    return { kind: "none" };
  }
}

/** Summarizes a Codex command string or argv for the driver request event. */
export function codexRequestCommand(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.join(" ");
  return undefined;
}

/** Responds immediately with a protocol refusal/cancellation for a request outside the active thread/turn. */
export function refuseForeignCodexRequest(
  peer: JsonRpcPeer,
  id: number | string,
  ask: CodexAsk,
): void {
  const refusal =
    ask.options.find((o) => o.decision === "deny") ??
    ask.options.find((o) => o.decision === "cancel");
  if (refusal) peer.respond(id, refusal.result);
  else if (ask.purpose === "question") peer.respond(id, { answers: {} });
  else peer.respondError(id, -32000, "Request does not belong to the active session or turn.");
}

/** Builds an immutable one-shot LiveApprovalEntry bound to a Codex peer and native RPC ID. */
export function buildCodexLiveApproval(args: {
  requestId: string;
  peer: JsonRpcPeer;
  rpcId: number | string;
  epoch: number;
  scope: CodexNativeScope;
  itemId: string | undefined;
  ask: CodexAsk;
}): LiveApprovalEntry {
  const wireByOption = new Map<string, unknown>();
  let refusalWire: unknown;
  for (const o of args.ask.options) {
    const frozenWire = freezeSnapshot(o.result);
    const wire = frozenWire.ok ? frozenWire.value : o.result;
    wireByOption.set(o.id, wire);
    if (refusalWire === undefined && o.decision === "deny") refusalWire = wire;
  }
  if (refusalWire === undefined) {
    const cancelOpt = args.ask.options.find((o) => o.decision === "cancel");
    if (cancelOpt) refusalWire = wireByOption.get(cancelOpt.id);
  }
  const boundPeer = args.peer;
  const boundRpcId = args.rpcId;
  const boundRefusal = refusalWire ?? { decision: "decline" };
  return createLiveApproval({
    requestId: args.requestId,
    identity: {
      peer: boundPeer,
      epoch: args.epoch,
      nativeRequestId: boundRpcId,
      ...(args.scope.threadId !== undefined && { nativeThreadId: args.scope.threadId }),
      ...(args.scope.turnId !== undefined && { nativeTurnId: args.scope.turnId }),
      ...(args.itemId !== undefined && { nativeItemId: args.itemId }),
    },
    options: args.ask.options,
    review: args.ask.review,
    deliver: (optId) => boundPeer.respond(boundRpcId, wireByOption.get(optId)),
    cancel: () => boundPeer.respond(boundRpcId, boundRefusal),
  });
}
