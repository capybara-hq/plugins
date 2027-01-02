import { createHash } from "node:crypto";
import { EXTERNAL_EVENT_LIMITS, type ExternalReviewFailure } from "@capybara-hq/plugin-sdk";
import {
  createLiveApproval,
  freezeSnapshot,
  hasInvalidUnicodeOrNul,
  type LiveApprovalEntry,
  type LiveApprovalIdentity,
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
const FILE_CHANGE_KEYS = new Set(["path", "kind", "diff"]);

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

export function isCodexFileApproval(method: string): boolean {
  return method === "item/fileChange/requestApproval" || method === "applyPatchApproval";
}

/** Extracts the resolved native RPC ID when a `serverRequest/resolved` applies to `sessionId`. */
export function resolvedRequestIdFor(
  params: Json,
  sessionId: string | undefined,
): string | number | undefined {
  const rpcId = params.requestId;
  if (typeof rpcId !== "string" && typeof rpcId !== "number") return undefined;
  if (params.threadId !== undefined && params.threadId !== null && params.threadId !== sessionId) {
    return undefined;
  }
  return rpcId;
}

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
/** Cap on tracked lost/completed markers before falling back to a turn-wide lost state. */
export const CODEX_UNRETAINED_IDS_MAX = 256;

export type FileMaterialLookup =
  | { readonly kind: "none"; readonly version: "none" }
  | {
      readonly kind: "changes";
      readonly changes: readonly Json[];
      readonly hash: string;
      readonly version: string;
    }
  | {
      readonly kind: "lost";
      readonly reason: ExternalReviewFailure;
      readonly version: string;
    }
  | { readonly kind: "completed"; readonly version: "completed" };

const NONE_MATERIAL: FileMaterialLookup = { kind: "none", version: "none" };
const COMPLETED_MATERIAL: Extract<FileMaterialLookup, { kind: "completed" }> = {
  kind: "completed",
  version: "completed",
};

type StoredMaterial =
  | (Extract<FileMaterialLookup, { kind: "changes" }> & { readonly bytes: number })
  | Extract<FileMaterialLookup, { kind: "lost" | "completed" }>;

function lostMaterial(
  reason: ExternalReviewFailure,
): Extract<FileMaterialLookup, { kind: "lost" }> {
  return { kind: "lost", reason, version: `lost:${reason}` };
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

/**
 * Normalizes a `FileUpdateChange[]` array to canonical JSON and SHA-256 hash.
 * When `strictKeys` is true (inline approval comparison), rejects unknown entry fields.
 */
export function hashNormalizedChanges(
  rawChanges: unknown,
  strictKeys = false,
):
  | { ok: true; changes: readonly Json[]; bytes: number; hash: string }
  | { ok: false; reason: ExternalReviewFailure } {
  if (!Array.isArray(rawChanges)) return { ok: false, reason: "capture_failed" };
  const normalized: Json[] = [];
  for (const raw of rawChanges) {
    const entry = obj(raw);
    if (!entry) return { ok: false, reason: "capture_failed" };
    if (
      strictKeys &&
      Object.entries(entry).some(([k, v]) => v !== undefined && !FILE_CHANGE_KEYS.has(k))
    ) {
      return { ok: false, reason: "capture_failed" };
    }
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
 * Per-turn unified material-version state for Codex `fileChange` items:
 * `none` | `changes(hash)` | `lost(reason)` | `completed`, plus bounded scope-missing & turn-wide loss.
 */
export class CodexFileChangeCache {
  private readonly states = new Map<string, StoredMaterial>();
  private readonly completedOrder = new Set<string>();
  private totalBytes = 0;
  private lostCount = 0;
  private completedEvicted = false;
  private turnLostReason: ExternalReviewFailure | undefined;

  clear(): void {
    this.states.clear();
    this.completedOrder.clear();
    this.totalBytes = 0;
    this.lostCount = 0;
    this.completedEvicted = false;
    this.turnLostReason = undefined;
  }

  markTurnLost(reason: ExternalReviewFailure = "capture_failed"): void {
    this.turnLostReason ??= reason;
  }

  private trackCompleted(key: string): void {
    if (this.completedOrder.has(key)) return;
    if (this.completedOrder.size >= CODEX_UNRETAINED_IDS_MAX) {
      const oldest = this.completedOrder.values().next().value;
      if (oldest !== undefined) {
        this.completedOrder.delete(oldest);
        this.states.delete(oldest);
      }
      this.completedEvicted = true;
    }
    this.completedOrder.add(key);
  }

  private setState(key: string, next: StoredMaterial): void {
    const prev = this.states.get(key);
    if (prev?.kind === "changes") this.totalBytes -= prev.bytes;
    if (prev?.kind === "lost" && next.kind !== "lost") this.lostCount -= 1;
    if (prev?.kind === "completed" && next.kind !== "completed") this.completedOrder.delete(key);

    if (next.kind === "lost" && prev?.kind !== "lost") {
      if (this.lostCount >= CODEX_UNRETAINED_IDS_MAX) {
        if (prev !== undefined) this.states.delete(key);
        this.markTurnLost("capture_failed");
        return;
      }
      this.lostCount += 1;
    } else if (next.kind === "completed") {
      this.trackCompleted(key);
    } else if (next.kind === "changes") {
      this.totalBytes += next.bytes;
    }
    this.states.set(key, next);
  }

  /** Returns true when a live approval's frozen material version still matches current state. */
  isCurrent(id: LiveApprovalIdentity): boolean {
    return (
      id.materialVersion === undefined ||
      this.lookup(id.nativeThreadId, id.nativeTurnId, id.nativeItemId).version ===
        id.materialVersion
    );
  }

  /** Applies a verified-scope `item/started`, `item/fileChange/patchUpdated`, or `item/completed`. */
  observeNotification(
    method: "item/started" | "item/fileChange/patchUpdated" | "item/completed",
    params: Json,
    scope: CodexNativeScope,
  ): boolean {
    const item = obj(params.item);
    const itemId =
      method === "item/fileChange/patchUpdated"
        ? (str(params.itemId) ?? str(item?.id))
        : str(item?.id);
    if (!itemId) return false;
    if (method === "item/started" && item?.type !== "fileChange") return false;
    const key =
      scope.threadId && scope.turnId
        ? fileChangeKey(scope.threadId, scope.turnId, itemId)
        : undefined;
    if (
      method === "item/completed" &&
      item?.type !== "fileChange" &&
      (!key || !this.states.has(key))
    ) {
      return false;
    }
    if (!key) {
      this.setState(`item:${itemId}`, lostMaterial("capture_failed"));
      return true;
    }
    if (method === "item/completed") {
      this.setState(key, COMPLETED_MATERIAL);
      return true;
    }
    const rawChanges =
      method === "item/fileChange/patchUpdated" && params.changes !== undefined
        ? params.changes
        : item?.changes;
    this.record(key, rawChanges, method === "item/started");
    return true;
  }

  private record(key: string, rawChanges: unknown, isStart: boolean): void {
    const prev = this.states.get(key);
    if (
      prev?.kind === "lost" ||
      (!isStart && (prev?.kind === "completed" || (prev === undefined && this.completedEvicted)))
    ) {
      return;
    }

    const parsed = hashNormalizedChanges(rawChanges);
    if (!parsed.ok) {
      this.setState(key, lostMaterial(parsed.reason));
      return;
    }
    if (prev?.kind === "changes" && prev.hash === parsed.hash) return;

    const nextTotal = this.totalBytes - (prev?.kind === "changes" ? prev.bytes : 0) + parsed.bytes;
    if (nextTotal > CODEX_FILE_CACHE_MAX_BYTES) {
      this.setState(key, lostMaterial("too_large"));
      return;
    }
    this.setState(key, {
      kind: "changes",
      changes: parsed.changes,
      bytes: parsed.bytes,
      hash: parsed.hash,
      version: `changes:${parsed.hash}`,
    });
  }

  lookup(
    threadId: string | undefined,
    turnId: string | undefined,
    itemId: string | undefined,
  ): FileMaterialLookup {
    if (this.turnLostReason !== undefined) return lostMaterial(this.turnLostReason);
    if (itemId !== undefined) {
      const itemLost = this.states.get(`item:${itemId}`);
      if (itemLost !== undefined) return itemLost;
    }
    if (!threadId || !turnId || !itemId) return NONE_MATERIAL;
    const state = this.states.get(fileChangeKey(threadId, turnId, itemId));
    if (state !== undefined) return state;
    return this.completedEvicted ? lostMaterial("capture_failed") : NONE_MATERIAL;
  }
}

/** Removes matching live approvals, optionally sending protocol refusals and signaling channel failure. */
export function closeCodexRequests(args: {
  requests: Map<string, LiveApprovalEntry>;
  pred: (entry: LiveApprovalEntry) => boolean;
  reason: "cancelled" | "superseded";
  sendRefusal: boolean;
  onEmpty: () => void;
  onClosed: (requestId: string, reason: "cancelled" | "superseded") => void;
}): boolean {
  const hadOpen = args.requests.size > 0;
  const closed: LiveApprovalEntry[] = [];
  for (const [k, entry] of args.requests) {
    if (!args.pred(entry)) continue;
    args.requests.delete(k);
    closed.push(entry);
  }
  if (hadOpen && !args.requests.size) args.onEmpty();
  let broken = false;
  for (const entry of closed) {
    if (args.sendRefusal && !broken && entry.cancel && !entry.cancel()) broken = true;
    args.onClosed(entry.requestId, broken ? "cancelled" : args.reason);
  }
  return broken;
}

/** Builds the driver request event emitted for an admitted Codex approval or question. */
export function codexRequestEvent(
  requestId: string,
  params: Json,
  ask: CodexAsk,
  review: LiveApprovalEntry["review"],
  defaultCwd: string | undefined,
) {
  const command = codexRequestCommand(params.command);
  const cwd = typeof params.cwd === "string" ? params.cwd : defaultCwd;
  return {
    type: "request" as const,
    requestId,
    purpose: ask.purpose,
    title: ask.title,
    ...(ask.detail !== undefined && { detail: ask.detail }),
    ...(review !== undefined && { review }),
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    options: ask.options.map(({ id: oid, label, decision }) => ({ id: oid, label, decision })),
  };
}

/** Summarizes a Codex command string or argv for the driver request event. */
function codexRequestCommand(raw: unknown): string | undefined {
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
  materialVersion?: string | undefined;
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
      ...(args.materialVersion !== undefined && { materialVersion: args.materialVersion }),
    },
    options: args.ask.options,
    review: args.ask.review,
    deliver: (optId) => boundPeer.respond(boundRpcId, wireByOption.get(optId)),
    cancel: () => boundPeer.respond(boundRpcId, boundRefusal),
  });
}
