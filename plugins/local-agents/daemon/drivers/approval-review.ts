// Exact approval content capture, omission restriction, and live answer verification.

import { createHash } from "node:crypto";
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

export interface ReviewOptionSpec {
  id: string;
  decision: AnswerDecision;
  label: LocalizedName;
  /** Required for positive options ("allow" | "allow-session"). */
  scope?: ExternalReviewScope;
  /** Exact human-readable effect included in review.text before hashing. */
  effect: string;
}

export interface ReviewSection {
  label: string;
  value: string;
}

export type CapturedApproval<O extends ReviewOptionSpec = ReviewOptionSpec> =
  | { kind: "request"; options: O[]; review: ExternalReview }
  | { kind: "unavailable" };

export interface LiveApprovalSnapshot<O extends { id: string; decision: AnswerDecision }> {
  payload: unknown;
  options: readonly O[];
  review: ExternalReview | undefined;
  integrityHash: string;
}

export type LiveAnswerCheck =
  | { ok: true; decision: AnswerDecision }
  | { ok: false; reason: "unknown_option" | "integrity_mismatch" | "invalid_binding" };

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

/** Quotes an argv array unambiguously while preserving empty entries, whitespace and Unicode. */
export function quoteArgv(argv: readonly string[]): string {
  return argv.map((arg) => `'${arg.replace(/'/g, "'\\''")}'`).join(" ");
}

/** Formats an arbitrary JSON-compatible value verbatim without truncation. */
export function formatVerbatim(value: unknown): { ok: true; text: string } | { ok: false } {
  if (typeof value === "string") {
    return INVALID_UNICODE_RE.test(value) ? { ok: false } : { ok: true, text: value };
  }
  if (hasInvalidUnicodeOrNul(value)) return { ok: false };
  try {
    const text = JSON.stringify(value, null, 2);
    if (typeof text !== "string" || INVALID_UNICODE_RE.test(text)) return { ok: false };
    return { ok: true, text };
  } catch {
    return { ok: false };
  }
}

/** Appends every unfamiliar own defined property of `source` verbatim as readable JSON. */
export function appendUnfamiliarFields(
  sections: ReviewSection[],
  source: Record<string, unknown>,
  handledKeys: ReadonlySet<string>,
  capturedKeys: Set<string>,
  prefix = "Field",
): boolean {
  const keys = Object.keys(source)
    .filter((k) => !handledKeys.has(k) && source[k] !== undefined)
    .sort();
  for (const key of keys) {
    const formatted = formatVerbatim(source[key]);
    if (!formatted.ok) return false;
    sections.push({ label: `${prefix} ${key}`, value: formatted.text });
    capturedKeys.add(key);
  }
  return true;
}

/** Confirms every supplied own defined field (outside protocol framing keys) was captured. */
export function allSuppliedFieldsCaptured(
  source: Record<string, unknown>,
  capturedKeys: ReadonlySet<string>,
  framingKeys: ReadonlySet<string> = new Set(),
): boolean {
  for (const key of Object.keys(source)) {
    if (source[key] === undefined || framingKeys.has(key)) continue;
    if (!capturedKeys.has(key)) return false;
  }
  return true;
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
      title: [...title].slice(0, EXTERNAL_EVENT_LIMITS.titleChars).join(""),
      options: options.map((o) => ({
        id: o.id,
        answer: { decision: o.decision },
        label: {
          zh: [...o.label.zh].slice(0, EXTERNAL_EVENT_LIMITS.titleChars).join(""),
          en: [...o.label.en].slice(0, EXTERNAL_EVENT_LIMITS.titleChars).join(""),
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

function assembleReviewText(
  sections: readonly ReviewSection[],
  launchCwd: string | undefined,
  missing: readonly string[],
  options: readonly ReviewOptionSpec[],
): string {
  const parts = sections.map((s) => `${s.label}: ${s.value}`);
  if (launchCwd !== undefined) parts.push(`Launch cwd (not execution cwd): ${launchCwd}`);
  if (missing.length > 0) {
    parts.push(
      `Missing information from tool: ${missing.join(", ")} (only one-time approval or refusal is offered)`,
    );
  }
  parts.push(
    `Options:\n${options.map((o) => `- ${o.id} [${o.scope ?? o.decision}]: ${o.effect}`).join("\n")}`,
  );
  return parts.join("\n");
}

/**
 * Builds an `ExternalReview` and final offered option set according to the 2027-01-02 decision:
 * - Source omissions (`missing.length > 0`): allow only genuine one-shot approvals plus refusals.
 * - Capture failure / truncation / NUL / oversize: keep only deny/cancel with empty scopes.
 * - No usable option remaining: return `{ kind: "unavailable" }`.
 */
export function buildApprovalReview<O extends ReviewOptionSpec>(args: {
  rawSource: unknown;
  title: string;
  purpose?: RequestPurpose | undefined;
  sections: readonly ReviewSection[];
  launchCwd?: string | undefined;
  missing: readonly string[];
  options: readonly O[];
  captureFailure?: ExternalReviewFailure | undefined;
}): CapturedApproval<O> {
  const { keys: missing, failure: missingFailure } = normalizeMissing(args.missing);
  const initialFailure =
    args.captureFailure ??
    missingFailure ??
    (hasInvalidUnicodeOrNul(args.rawSource) ||
    hasInvalidUnicodeOrNul(args.sections) ||
    hasInvalidUnicodeOrNul(args.launchCwd) ||
    hasInvalidUnicodeOrNul(args.options)
      ? "capture_failed"
      : undefined);

  if (initialFailure !== undefined) {
    return buildNegativeFallback(args.options, initialFailure, missing);
  }

  const kept = restrictOptionsForOmissions(args.options, missing.length > 0);
  if (kept.length === 0) return { kind: "unavailable" };

  const scopeResult = buildScopes(kept);
  if (!scopeResult.ok) return buildNegativeFallback(args.options, "capture_failed", missing);

  const text = assembleReviewText(args.sections, args.launchCwd, missing, kept);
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

/** Computes an integrity seal over the frozen live callback payload, options and review. */
export function sealLiveApproval(
  payload: unknown,
  options: readonly { id: string; decision: AnswerDecision; wire?: unknown }[],
  review: ExternalReview | undefined,
): string {
  return createHash("sha256").update(JSON.stringify({ payload, options, review })).digest("hex");
}

function verifyPositiveBinding(
  review: ExternalReview | undefined,
  optionId: string,
  decision: "allow" | "allow-session",
  verify: AnswerVerification | undefined,
): boolean {
  if (!review?.complete || !verify || verify.decision !== decision) return false;
  if (typeof verify.digest !== "string" || !DIGEST_RE.test(verify.digest)) return false;
  if (
    typeof verify.expiresAt !== "number" ||
    !Number.isSafeInteger(verify.expiresAt) ||
    verify.expiresAt <= 0 ||
    (verify.now ?? Date.now()) >= verify.expiresAt
  ) {
    return false;
  }
  let recomputed: string;
  try {
    recomputed = externalReviewDigest(review.text);
  } catch {
    return false;
  }
  if (recomputed !== review.digest || recomputed !== verify.digest) return false;
  const scope = Object.getOwnPropertyDescriptor(review.scopes, optionId)?.value as
    | ExternalReviewScope
    | undefined;
  if (decision === "allow-session") return scope === "session" && review.missing.length === 0;
  if (scope !== "once" && scope !== "turn") return false;
  return review.missing.length === 0 || scope === "once";
}

/** Verifies the live callback snapshot, option mapping, digest and expiry immediately before replying. */
export function verifyLiveApprovalAnswer<
  O extends { id: string; decision: AnswerDecision; wire?: unknown },
>(
  snapshot: LiveApprovalSnapshot<O>,
  optionId: string,
  verify?: AnswerVerification,
): LiveAnswerCheck {
  const option = snapshot.options.find((o) => o.id === optionId);
  if (!option) return { ok: false, reason: "unknown_option" };

  let currentSeal: string;
  try {
    currentSeal = sealLiveApproval(snapshot.payload, snapshot.options, snapshot.review);
  } catch {
    return { ok: false, reason: "integrity_mismatch" };
  }
  if (currentSeal !== snapshot.integrityHash) {
    return { ok: false, reason: "integrity_mismatch" };
  }

  // Denials and cancellations always remain available regardless of digest or expiry.
  if (option.decision === "deny" || option.decision === "cancel") {
    return { ok: true, decision: option.decision };
  }

  // Ordinary questions carry no review and require no digest binding.
  if (option.decision === "choice") {
    return snapshot.review === undefined
      ? { ok: true, decision: "choice" }
      : { ok: false, reason: "invalid_binding" };
  }

  return verifyPositiveBinding(snapshot.review, optionId, option.decision, verify)
    ? { ok: true, decision: option.decision }
    : { ok: false, reason: "invalid_binding" };
}
