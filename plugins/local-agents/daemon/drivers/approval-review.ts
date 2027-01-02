// Exact approval content capture, omission restriction, and immutable live answer bindings.

import {
  type AnswerDecision,
  EXTERNAL_EVENT_LIMITS,
  type ExternalReview,
  type ExternalReviewFailure,
  type ExternalReviewScope,
  externalReviewDigest,
  externalReviewTextBytes,
  type LocalizedName,
} from "@capybara-hq/plugin-sdk";
import type { AnswerVerification, RequestPurpose } from "../protocol.js";

const MISSING_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const INVALID_UNICODE_RE = /[\0\p{Cs}]/u;
const VISIBLE_CHAR_RE = /[^\s\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const REVIEW_META_LIMIT = 1024;
const MAX_MISSING_KEYS = 7;

/** Keys that only describe an action without naming a concrete target. */
export const DESCRIPTION_ONLY_KEYS: ReadonlySet<string> = new Set([
  "description",
  "title",
  "reason",
  "summary",
  "message",
]);

export interface ReviewOptionSpec {
  id: string;
  decision: AnswerDecision;
  label: LocalizedName;
  /** Required for positive options ("allow" | "allow-session"). */
  scope?: ExternalReviewScope;
  /** Exact human-readable effect included in review.text before hashing. */
  effect: string;
}

export type CapturedApproval<O extends ReviewOptionSpec = ReviewOptionSpec> =
  | { kind: "request"; options: O[]; review: ExternalReview }
  | { kind: "unavailable" };

export interface LiveApprovalIdentity {
  readonly peer?: object;
  readonly epoch: number;
  readonly nativeThreadId?: string;
  readonly nativeTurnId?: string;
  readonly nativeItemId?: string;
  readonly nativeRequestId: string | number;
  readonly materialVersion?: string;
}

export interface LiveApprovalOption {
  readonly id: string;
  readonly decision: AnswerDecision;
}

export interface LiveApprovalEntry {
  readonly requestId: string;
  readonly identity: LiveApprovalIdentity;
  readonly options: readonly LiveApprovalOption[];
  readonly review: ExternalReview | undefined;
  /** Bound at registration time with frozen native IDs/wire payloads; fires at most once. */
  readonly deliver: (optionId: string) => boolean;
  /** Optional protocol cancellation bound at registration time; fires at most once. */
  readonly cancel?: () => boolean;
}

/** Cuts `s` to at most `max` UTF-16 code units without splitting a surrogate pair. */
export function clipUtf16(s: string, max: number, ellipsis = false): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  const budget = ellipsis && max > 1 ? max - 1 : max;
  let end = budget;
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return ellipsis && max > 1 ? `${s.slice(0, end)}…` : s.slice(0, end);
}

/** Recursively freezes an object graph without throwing on already-frozen values. */
export function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      deepFreeze(k, seen);
      deepFreeze(v, seen);
    }
  } else {
    for (const v of Object.values(value)) deepFreeze(v, seen);
  }
  return Object.freeze(value);
}

/** Clones and deeply freezes a raw payload before any summarization or formatting. */
export function freezeSnapshot<T>(value: T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: deepFreeze(structuredClone(value)) };
  } catch {
    return { ok: false };
  }
}

/** Returns true if any string or object key contains NUL or an unpaired UTF-16 surrogate. */
export function hasInvalidUnicodeOrNul(value: unknown, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") return INVALID_UNICODE_RE.test(value);
  if (typeof value !== "object" || value === null || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => hasInvalidUnicodeOrNul(item, seen));
  for (const [k, v] of Object.entries(value)) {
    if (INVALID_UNICODE_RE.test(k) || hasInvalidUnicodeOrNul(v, seen)) return true;
  }
  return false;
}

function checkRawSources(sources: readonly unknown[]): ExternalReviewFailure | undefined {
  for (const source of sources) {
    if (hasInvalidUnicodeOrNul(source)) return "capture_failed";
    let encoded: string;
    try {
      const json = JSON.stringify(source);
      if (typeof json !== "string") return "capture_failed";
      encoded = json;
    } catch {
      return "capture_failed";
    }
    if (Buffer.byteLength(encoded) > EXTERNAL_EVENT_LIMITS.reviewBytes) return "too_large";
  }
  return undefined;
}

function buildNegativeFallback<O extends ReviewOptionSpec>(
  options: readonly O[],
  reason: ExternalReviewFailure,
  missing: readonly string[],
): CapturedApproval<O> {
  const negative = options.filter((o) => o.decision === "deny" || o.decision === "cancel");
  if (negative.length === 0) return { kind: "unavailable" };
  return {
    kind: "request",
    options: negative,
    review: {
      complete: false,
      text: null,
      reason,
      digest: null,
      missing: missing.length <= MAX_MISSING_KEYS ? [...missing] : [],
      scopes: {},
    },
  };
}

function estimateEventOverhead(
  title: string,
  purpose: RequestPurpose,
  options: readonly ReviewOptionSpec[],
  review: ExternalReview,
): { totalBytes: number; nonTextBytes: number } {
  const stub = {
    type: "external_request",
    payload: {
      treeId: "t".repeat(EXTERNAL_EVENT_LIMITS.idChars),
      turnId: "u".repeat(EXTERNAL_EVENT_LIMITS.idChars),
      requestId: "r".repeat(EXTERNAL_EVENT_LIMITS.idChars),
      ...(purpose !== undefined && { purpose }),
      title: clipUtf16(title, EXTERNAL_EVENT_LIMITS.titleChars, true),
      options: options.map((o) => ({
        id: o.id,
        answer: { decision: o.decision },
        label: {
          zh: clipUtf16(o.label.zh, EXTERNAL_EVENT_LIMITS.titleChars),
          en: clipUtf16(o.label.en, EXTERNAL_EVENT_LIMITS.titleChars),
        },
      })),
      review,
    },
  };
  const totalBytes = Buffer.byteLength(JSON.stringify(stub));
  const textBytes = review.complete ? externalReviewTextBytes(review.text) : 0;
  return { totalBytes, nonTextBytes: totalBytes - textBytes };
}

function normalizeMissing(rawMissing: readonly string[]): {
  keys: string[];
  failure?: ExternalReviewFailure;
} {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const key of rawMissing) {
    if (!MISSING_KEY_RE.test(key)) return { keys: [], failure: "capture_failed" };
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  if (keys.length > MAX_MISSING_KEYS) return { keys, failure: "too_large" };
  return { keys };
}

function restrictOptionsForOmissions<O extends ReviewOptionSpec>(
  options: readonly O[],
  hasOmissions: boolean,
): O[] {
  if (!hasOmissions) return [...options];
  return options.filter((o) => {
    if (o.decision === "deny" || o.decision === "cancel") return true;
    return o.decision === "allow" && o.scope === "once";
  });
}

function buildScopes(
  options: readonly ReviewOptionSpec[],
): { ok: true; scopes: Record<string, ExternalReviewScope> } | { ok: false } {
  const scopes: Record<string, ExternalReviewScope> = {};
  for (const opt of options) {
    if (opt.decision !== "allow" && opt.decision !== "allow-session") continue;
    const scope = opt.scope;
    if (opt.decision === "allow-session") {
      if (scope !== "session") return { ok: false };
      scopes[opt.id] = scope;
    } else {
      if (scope !== "once" && scope !== "turn") return { ok: false };
      scopes[opt.id] = scope;
    }
  }
  return { ok: true, scopes };
}

/**
 * Builds a structured JSON `ExternalReview` and final offered option set shared by all drivers:
 * - Pre-checks raw inputs and options for invalid Unicode, NUL bytes, and raw size before formatting.
 * - Serializes one structured JSON object (`JSON.stringify(..., null, 2)`) preserving exact keys,
 *   types, array order, empty entries, launch directory note, omissions, and option effects.
 * - Source omissions (`missing.length > 0`): allow only genuine one-shot approvals plus refusals.
 * - Capture failure / NUL / oversize: keep only deny/cancel with empty scopes.
 * - No usable option remaining: return `{ kind: "unavailable" }`.
 */
export function buildApprovalReview<O extends ReviewOptionSpec>(args: {
  tool: string;
  input: unknown;
  details?: Record<string, unknown> | undefined;
  rawSources?: readonly unknown[] | undefined;
  title: string;
  purpose?: RequestPurpose | undefined;
  launchCwd?: string | undefined;
  missing: readonly string[];
  options: readonly O[];
  captureFailure?: ExternalReviewFailure | undefined;
}): CapturedApproval<O> {
  const { keys: missing, failure: missingFailure } = normalizeMissing(args.missing);
  const rawFailure =
    args.captureFailure ??
    missingFailure ??
    (hasInvalidUnicodeOrNul(args.tool) ||
    hasInvalidUnicodeOrNul(args.input) ||
    hasInvalidUnicodeOrNul(args.details) ||
    hasInvalidUnicodeOrNul(args.launchCwd) ||
    hasInvalidUnicodeOrNul(args.options)
      ? "capture_failed"
      : checkRawSources(args.rawSources ?? []));

  if (rawFailure !== undefined) {
    return buildNegativeFallback(args.options, rawFailure, missing);
  }

  const kept = restrictOptionsForOmissions(args.options, missing.length > 0);
  if (kept.length === 0) return { kind: "unavailable" };

  const scopeResult = buildScopes(kept);
  if (!scopeResult.ok) return buildNegativeFallback(args.options, "capture_failed", missing);

  const doc: Record<string, unknown> = {
    tool: args.tool,
    input: args.input,
    ...(args.details !== undefined && Object.keys(args.details).length > 0 ? args.details : {}),
    ...(args.launchCwd !== undefined && {
      launchCwd: {
        path: args.launchCwd,
        note: "Launch working directory (not the execution working directory)",
      },
    }),
    missing,
    options: kept.map((o) => ({
      id: o.id,
      decision: o.decision,
      ...(o.scope !== undefined && { scope: o.scope }),
      effect: o.effect,
    })),
  };

  let text: string;
  try {
    const serialized = JSON.stringify(doc, null, 2);
    if (typeof serialized !== "string") {
      return buildNegativeFallback(args.options, "capture_failed", missing);
    }
    text = serialized;
  } catch {
    return buildNegativeFallback(args.options, "capture_failed", missing);
  }

  if (!VISIBLE_CHAR_RE.test(text) || hasInvalidUnicodeOrNul(text)) {
    return buildNegativeFallback(args.options, "capture_failed", missing);
  }

  let encodedBytes: number;
  let digest: string;
  try {
    encodedBytes = externalReviewTextBytes(text);
    digest = externalReviewDigest(text);
  } catch {
    return buildNegativeFallback(args.options, "capture_failed", missing);
  }

  if (encodedBytes > EXTERNAL_EVENT_LIMITS.reviewBytes) {
    return buildNegativeFallback(args.options, "too_large", missing);
  }

  const metaBytes = Buffer.byteLength(
    JSON.stringify({ complete: true, reason: null, digest, missing, scopes: scopeResult.scopes }),
  );
  if (metaBytes > REVIEW_META_LIMIT) {
    return buildNegativeFallback(args.options, "too_large", missing);
  }

  const review: ExternalReview = {
    complete: true,
    text,
    reason: null,
    digest,
    missing,
    scopes: scopeResult.scopes,
  };
  const { totalBytes, nonTextBytes } = estimateEventOverhead(
    args.title,
    args.purpose,
    kept,
    review,
  );
  if (
    totalBytes > EXTERNAL_EVENT_LIMITS.eventBytes ||
    nonTextBytes > EXTERNAL_EVENT_LIMITS.reviewBytes
  ) {
    return buildNegativeFallback(args.options, "too_large", missing);
  }

  return { kind: "request", options: kept, review };
}

/**
 * Verifies digest, scope, omission restrictions, and deadline (read right before returning)
 * for a positive approval decision. Returns an error message on failure, or undefined on success.
 */
export function checkPositiveBinding(
  review: ExternalReview | undefined,
  optionId: string,
  decision: "allow" | "allow-session",
  verify: { digest?: unknown; expiresAt?: unknown } | undefined,
  now: () => number = Date.now,
): string | undefined {
  if (!verify || typeof verify.digest !== "string" || !DIGEST_RE.test(verify.digest)) {
    return "Positive approval requires a valid review digest.";
  }
  if (!review?.complete) {
    return "Approval review is missing or incomplete.";
  }
  let recomputed: string;
  try {
    recomputed = externalReviewDigest(review.text);
  } catch {
    return "Approval review digest could not be verified.";
  }
  if (recomputed !== review.digest || recomputed !== verify.digest) {
    return "Approval digest does not match the live request.";
  }
  const scope = Object.getOwnPropertyDescriptor(review.scopes, optionId)?.value as
    | ExternalReviewScope
    | undefined;
  if (decision === "allow-session") {
    if (scope !== "session" || review.missing.length > 0) {
      return "Session approval is not permitted for this request.";
    }
  } else if (scope !== "once" && scope !== "turn") {
    return "Approval option has no verified scope.";
  } else if (review.missing.length > 0 && scope !== "once") {
    return "Omitted tool details restrict approval to allow once.";
  }
  const currentMs = now();
  if (
    typeof verify.expiresAt !== "number" ||
    !Number.isSafeInteger(verify.expiresAt) ||
    verify.expiresAt <= 0 ||
    currentMs >= verify.expiresAt
  ) {
    return "Approval decision has expired or lacks a valid expiry.";
  }
  return undefined;
}

/** Creates an immutable, one-shot live approval entry whose callback closes over native IDs. */
export function createLiveApproval(args: {
  requestId: string;
  identity: LiveApprovalIdentity;
  options: readonly LiveApprovalOption[];
  review: ExternalReview | undefined;
  /** Writes the wire reply; returns true only when actually handed to a writable channel. */
  deliver: (optionId: string) => boolean;
  /** Optional protocol cancellation; returns true only when actually handed to a writable channel. */
  cancel?: () => boolean;
}): LiveApprovalEntry {
  const identity: LiveApprovalIdentity = Object.freeze({ ...args.identity });
  const options = deepFreeze(args.options.map((o) => ({ id: o.id, decision: o.decision })));
  const review = args.review ? deepFreeze(args.review) : undefined;
  let settled = false;
  const deliver = (optionId: string): boolean => {
    if (settled) return false;
    settled = true;
    try {
      return args.deliver(optionId);
    } catch {
      return false;
    }
  };
  const cancel = args.cancel
    ? (): boolean => {
        if (settled) return false;
        settled = true;
        try {
          return args.cancel?.() ?? false;
        } catch {
          return false;
        }
      }
    : undefined;
  return Object.freeze({
    requestId: args.requestId,
    identity,
    options,
    review,
    deliver,
    ...(cancel !== undefined && { cancel }),
  });
}

/** Shared answer verification and one-shot delivery used by Claude, Codex, and ACP drivers. */
export function answerLiveApproval(args: {
  requests: Map<string, LiveApprovalEntry>;
  requestId: string;
  optionId: string;
  verify?: AnswerVerification | undefined;
  isIdentityCurrent: (identity: LiveApprovalIdentity) => boolean;
  now?: (() => number) | undefined;
  onBeforeDeliver?: (entry: LiveApprovalEntry, optionId: string) => void;
  onAfterRemove?: () => void;
  onDeliveryFailed?: (entry: LiveApprovalEntry) => void;
}): boolean {
  const entry = args.requests.get(args.requestId);
  if (
    entry === undefined ||
    !Object.isFrozen(entry) ||
    entry.requestId !== args.requestId ||
    !args.isIdentityCurrent(entry.identity)
  ) {
    return false;
  }
  const option = entry.options.find((o) => o.id === args.optionId);
  if (!option) throw new Error(`Unknown option "${args.optionId}".`);

  if (option.decision === "allow" || option.decision === "allow-session") {
    if (!args.verify || args.verify.decision !== option.decision) return false;
    if (
      checkPositiveBinding(
        entry.review,
        args.optionId,
        option.decision,
        args.verify,
        args.now ?? Date.now,
      ) !== undefined
    ) {
      return false;
    }
  } else if (option.decision === "choice") {
    if (entry.review !== undefined) return false;
  }

  if (args.requests.get(args.requestId) !== entry || !args.isIdentityCurrent(entry.identity)) {
    return false;
  }
  args.requests.delete(args.requestId);
  args.onAfterRemove?.();
  args.onBeforeDeliver?.(entry, args.optionId);
  if (!entry.deliver(args.optionId)) {
    args.onDeliveryFailed?.(entry);
    return false;
  }
  return true;
}
