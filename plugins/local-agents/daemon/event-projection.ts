// Driver-event to ExternalEvent projection, text splitting, and byte/count batching.

import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  EXTERNAL_EVENT_LIMITS,
  EXTERNAL_OPTION_ID_RE,
  type ExternalEvent,
  type ExternalReview,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { clipUtf16 } from "./drivers/approval-review.js";
import { vendorDiagnostic } from "./failure.js";
import type { DriverEvent } from "./protocol.js";

const ENC = new TextEncoder();
const bytes = (s: string): number => ENC.encode(s).length;

/** Activity details are trimmed to this (well inside the SDK limit). */
export const DETAIL_MAX_BYTES = 16 * 1024;

/** Bytes of one frame body kept free for the envelope around the events. */
const ENVELOPE_BYTES = 4096;

/** An id the SDK accepts: invalid characters become `_`, room is left for `-<n>` suffixes. */
export function safeId(id: string, max = 120): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, max);
  return cleaned === "" ? "x" : cleaned;
}

/** Cuts `s` to at most `max` UTF-8 bytes at a character boundary. */
export function headBytes(s: string, max: number): string {
  if (max <= 0) return "";
  if (bytes(s) <= max) return s;
  let lo = 0;
  let hi = Math.min(s.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(s.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  // Never end inside a surrogate pair.
  const last = s.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** Text over `maxBytes` is cut and says how much stayed on the device. */
export function trimText(text: string, maxBytes = DETAIL_MAX_BYTES): string {
  if (bytes(text) <= maxBytes) return text;
  const note = (n: number) => `… (${n} more characters on the device)`;
  let head = headBytes(text, maxBytes - bytes(note(text.length)));
  head = headBytes(head, maxBytes - bytes(note(text.length - head.length)));
  return `${head}${note(text.length - head.length)}`;
}

function trimTitle(title: string): string {
  const t = title.trim() === "" ? "Activity" : title;
  return clipUtf16(t, EXTERNAL_EVENT_LIMITS.titleChars, true);
}

function clip(s: string, max: number): string {
  return clipUtf16(s, max, false);
}

/** Splits `text` into pieces of at most `maxBytes` UTF-8 bytes, never inside a character. */
export function splitText(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest !== "") {
    const piece = headBytes(rest, maxBytes);
    const take = piece === "" ? ([...rest][0] ?? rest) : piece;
    out.push(take);
    rest = rest.slice(take.length);
  }
  return out;
}

const jsonBytes = (e: ExternalEvent): number => bytes(JSON.stringify(e));

/** The messages of one assistant message: the first keeps the id, the rest are `<id>-<n>`. */
function messageEvents(messageId: string, text: string): ExternalEvent[] {
  const id = safeId(messageId);
  let size: number = EXTERNAL_EVENT_LIMITS.textBytes;
  for (;;) {
    const pieces = splitText(text, size);
    const events = pieces.map(
      (piece, i): ExternalEvent => ({
        type: "external_message",
        payload: {
          messageId: i === 0 ? id : `${id}-${i}`,
          role: "assistant",
          text: piece,
        },
      }),
    );
    if (events.every((e) => jsonBytes(e) <= EXTERNAL_EVENT_LIMITS.eventBytes) || size <= 256)
      return events.length > 0
        ? events
        : [{ type: "external_message", payload: { messageId: id, role: "assistant", text: "" } }];
    size = Math.floor(size / 2);
  }
}

/** The options of a request: at most the limit, with every id once without rewriting it. */
export function uniqueOptions<T extends { id: string; decision: string }>(options: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const o of options) {
    const id = o.id;
    if (!EXTERNAL_OPTION_ID_RE.test(id)) throw Error("Invalid option id.");
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(o);
  }
  const shown = out.slice(0, EXTERNAL_EVENT_LIMITS.options);
  const refusal = (o: T) => o.decision === "deny" || o.decision === "cancel";
  const fallback = out.find(refusal);
  if (fallback && !shown.some(refusal)) shown[shown.length - 1] = fallback;
  return shown;
}

const SAFE_FALLBACK_TITLE = "Approval request";

function fallbackOptionLabel(decision: string): { zh: string; en: string } {
  if (decision === "cancel") return { zh: "取消", en: "Cancel" };
  return { zh: "拒绝", en: "Deny" };
}

function projectReviewedRequest(
  e: Extract<DriverEvent, { type: "request" }>,
  binding: { treeId: string; turnId: string },
  review: ExternalReview,
): ExternalEvent[] {
  const requestId = safeId(e.requestId, 128);
  const title = trimTitle(e.title);
  const formatOptions = (opts: typeof e.options, safeLabels = false) =>
    uniqueOptions(opts).map((o) => ({
      id: o.id,
      answer: { decision: o.decision },
      label: safeLabels
        ? fallbackOptionLabel(o.decision)
        : {
            zh: clip(o.label.zh, EXTERNAL_EVENT_LIMITS.titleChars),
            en: clip(o.label.en, EXTERNAL_EVENT_LIMITS.titleChars),
          },
    }));

  const buildEvent = (
    opts: typeof e.options,
    rev: ExternalReview,
    safe = false,
  ): ExternalEvent => ({
    type: "external_request",
    payload: {
      requestId,
      ...(e.purpose !== undefined && { purpose: e.purpose }),
      treeId: binding.treeId,
      turnId: binding.turnId,
      title: safe ? SAFE_FALLBACK_TITLE : title,
      options: formatOptions(opts, safe),
      review: rev,
    },
  });

  if (e.options.length > 0) {
    try {
      return parseExternalEvents([buildEvent(e.options, review)]);
    } catch {
      // Fall through to negative-only capture failure or approval_unavailable.
    }
  }

  const negative = e.options.filter((o) => o.decision === "deny" || o.decision === "cancel");
  if (negative.length > 0) {
    const reason = review.complete ? "too_large" : review.reason;
    const failedReview: ExternalReview = {
      complete: false,
      text: null,
      reason,
      digest: null,
      missing: review.missing.slice(0, 7),
      scopes: {},
    };
    try {
      return parseExternalEvents([buildEvent(negative, failedReview, true)]);
    } catch {
      // Fall through to parameter-free approval_unavailable notice.
    }
  }

  return [
    {
      type: "external_notice",
      payload: { noticeId: safeId(`unavail-${requestId}`, 128), code: "approval_unavailable" },
    },
  ];
}

/** The external events of one driver event (none for session and delta events). */
export function toExternalEvents(
  e: DriverEvent,
  binding?: { treeId: string; turnId: string },
): ExternalEvent[] {
  switch (e.type) {
    case "notice":
      return [
        { type: "external_notice", payload: { noticeId: safeId(e.noticeId, 128), code: e.code } },
      ];
    case "message":
      return messageEvents(e.messageId, e.text);
    case "activity": {
      const detail = e.detail === undefined ? undefined : trimText(e.detail);
      return [
        {
          type: "external_activity",
          payload: {
            activityId: safeId(e.activityId, 128),
            title: trimTitle(e.title),
            ...(detail !== undefined && { detail }),
            status: e.status,
          },
        },
      ];
    }
    case "request_closed":
      return [
        {
          type: "external_request_closed",
          payload: { requestId: safeId(e.requestId, 128), reason: e.reason },
        },
      ];
    case "request": {
      if (!binding) throw Error("Missing request binding.");
      if (e.review !== undefined) {
        return projectReviewedRequest(e, binding, e.review);
      }
      const detail = e.detail === undefined ? undefined : trimText(e.detail);
      return [
        {
          type: "external_request",
          payload: {
            requestId: safeId(e.requestId, 128),
            ...(e.purpose !== undefined && { purpose: e.purpose }),
            treeId: binding.treeId,
            turnId: binding.turnId,
            title: trimTitle(e.title),
            ...(detail !== undefined && { detail }),
            options: uniqueOptions(e.options).map((o) => ({
              id: o.id,
              answer: { decision: o.decision },
              label: {
                zh: clip(o.label.zh, EXTERNAL_EVENT_LIMITS.titleChars),
                en: clip(o.label.en, EXTERNAL_EVENT_LIMITS.titleChars),
              },
            })),
          },
        },
      ];
    }
    case "turn": {
      if (!binding) throw Error("Missing turn binding.");
      const diagnostic =
        e.state === "failed" && e.diagnostic ? vendorDiagnostic(e.diagnostic) : undefined;
      const contextWindow =
        e.state === "ended" && !e.cancelled
          ? Object.getOwnPropertyDescriptor(e, "contextWindow")?.value
          : undefined;
      return parseExternalEvents([
        {
          type: "external_turn",
          payload: {
            ...binding,
            state: e.state,
            contextWindow,
            ...(e.state === "failed" && { code: e.code ?? "other" }),
            ...(diagnostic && { diagnostic }),
          },
        },
      ]);
    }
    default:
      return [];
  }
}

/** Groups events into frames within event count and serialized byte limits without splitting one event. */
export function batchEvents(events: ExternalEvent[]): ExternalEvent[][] {
  const maxBody = Math.min(
    EXTERNAL_EVENT_LIMITS.callBytes - ENVELOPE_BYTES,
    DEVICE_SERVICE_EVENT_MAX_BODY - ENVELOPE_BYTES,
  );
  const batches: ExternalEvent[][] = [];
  let current: ExternalEvent[] = [];
  let size = 1;
  for (const e of events) {
    const n = jsonBytes(e) + 1;
    if (
      current.length > 0 &&
      (current.length >= EXTERNAL_EVENT_LIMITS.events || size + n > maxBody)
    ) {
      batches.push(current);
      current = [];
      size = 1;
    }
    current.push(e);
    size += n;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
