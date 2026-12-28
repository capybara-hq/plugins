import Anthropic from "@anthropic-ai/sdk";
import {
  isModelError,
  isNetDeniedError,
  ModelError,
  type ModelErrorKind,
  type NetDeniedError,
} from "@capybara-hq/plugin-sdk";

/** `retry-after-ms`（毫秒）优先，其次 `retry-after`（秒或 HTTP 日期）。 */
function retryAfterMs(headers: Headers | undefined): number | undefined {
  if (headers === undefined) return undefined;
  const ms = headers.get("retry-after-ms");
  if (ms !== null && ms.trim() !== "" && Number.isFinite(Number(ms)))
    return Math.max(0, Number(ms));
  const ra = headers.get("retry-after");
  if (ra === null || ra.trim() === "") return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  const at = Date.parse(ra);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** 按 API 返回的错误 `type` 分类（流中途的 error 事件没有 HTTP 状态码，只能看 type）。 */
function kindFromType(type: string | null | undefined): ModelErrorKind | null {
  switch (type) {
    case "rate_limit_error":
      return "rate_limited";
    case "overloaded_error":
      return "overloaded";
    case "api_error":
      return "server";
    case "timeout_error":
      return "timeout";
    case "authentication_error":
    case "permission_error":
    case "billing_error":
      return "auth";
    case "request_too_large":
      return "context_overflow";
    case "invalid_request_error":
    case "not_found_error":
      return "invalid_request";
    default:
      return null;
  }
}

/** The kernel's `NetDeniedError`, thrown directly or wrapped by the SDK (`cause`); else undefined. */
function netDenied(e: unknown): NetDeniedError | undefined {
  if (isNetDeniedError(e)) return e;
  const cause = typeof e === "object" && e !== null ? (e as { cause?: unknown }).cause : undefined;
  return isNetDeniedError(cause) ? cause : undefined;
}

function kindFromApiError(e: InstanceType<typeof Anthropic.APIError>): ModelErrorKind {
  const status = e.status;
  if (status === 529 || e.type === "overloaded_error") return "overloaded";
  if (status === 413) return "context_overflow";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (typeof status === "number" && status >= 500) return "server";
  if (typeof status === "number" && status >= 400) {
    return kindFromType(e.type) ?? "invalid_request";
  }
  // No status code: mid-stream error event
  return kindFromType(e.type) ?? "server";
}

/**
 * SDK exception to ModelError. Classifies only by exception class, HTTP status, and API error
 * `type` (never matching error message strings). An aborted `signal` always wins (after abort,
 * the SDK may throw connection errors).
 */
export function toModelError(e: unknown, signal?: AbortSignal): ModelError {
  if (isModelError(e)) return e as ModelError;
  const message = e instanceof Error ? e.message : String(e);
  const make = (kind: ModelErrorKind, extra?: { retryAfterMs?: number }) =>
    new ModelError(kind, `Anthropic: ${message}`, { cause: e, ...extra });

  if (signal?.aborted || e instanceof Anthropic.APIUserAbortError) {
    return new ModelError("aborted", "Request aborted", { cause: e });
  }
  // The kernel's network rules refused an org's API URL: invalid_request (retrying is useless),
  // naming the host, never the URL's path, query or headers
  const denied = netDenied(e);
  if (denied) {
    return new ModelError(
      "invalid_request",
      `Anthropic: the request to ${denied.host || "the API URL"} was refused by the platform's network rules: ${denied.message} Ask an administrator to check the API URL.`,
      { cause: denied },
    );
  }
  if (e instanceof Anthropic.APIConnectionTimeoutError) return make("timeout");
  if (e instanceof Anthropic.APIConnectionError) return make("network");
  if (e instanceof Anthropic.RateLimitError) {
    const ms = retryAfterMs(e.headers);
    return make("rate_limited", ms !== undefined ? { retryAfterMs: ms } : undefined);
  }
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return make("auth");
  }
  if (e instanceof Anthropic.BadRequestError) {
    // Anthropic has no dedicated context overflow type; only classify as context_overflow when type matches
    return make(
      kindFromType(e.type) === "context_overflow" ? "context_overflow" : "invalid_request",
    );
  }
  if (e instanceof Anthropic.APIError) return make(kindFromApiError(e));
  return make("server");
}
