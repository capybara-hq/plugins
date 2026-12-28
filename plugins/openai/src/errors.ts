import {
  isModelError,
  isNetDeniedError,
  ModelError,
  type ModelErrorKind,
  type NetDeniedError,
} from "@capybara-hq/plugin-sdk";
import OpenAI from "openai";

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

/**
 * 按结构化错误 `code` 分类：流中途的 error 事件与 `response.failed` 没有 HTTP 状态码，只能看 code。
 * 未知 code 返回 null，由调用方决定默认值。
 */
export function kindFromCode(code: string | null | undefined): ModelErrorKind | null {
  switch (code) {
    case "rate_limit_exceeded":
      return "rate_limited";
    case "server_error":
      return "server";
    case "context_length_exceeded":
      return "context_overflow";
    case "insufficient_quota":
    case "invalid_api_key":
      return "auth";
    case null:
    case undefined:
      return null;
    default:
      // 其余已知 code（invalid_prompt、invalid_image 等）都是请求本身的问题
      return code.startsWith("invalid_") || code.startsWith("image_") ? "invalid_request" : null;
  }
}

/** The kernel's `NetDeniedError`, thrown directly or wrapped by the SDK (`cause`); else undefined. */
function netDenied(e: unknown): NetDeniedError | undefined {
  if (isNetDeniedError(e)) return e;
  const cause = typeof e === "object" && e !== null ? (e as { cause?: unknown }).cause : undefined;
  return isNetDeniedError(cause) ? cause : undefined;
}

type ErrorMaker = (kind: ModelErrorKind, extra?: { retryAfterMs?: number }) => ModelError;

function unwrapModelError(e: unknown): ModelError | undefined {
  if (isModelError(e)) return e as ModelError;
  // A ModelError thrown inside the SDK's fetch comes back wrapped (APIConnectionError): keep it
  const wrapped =
    typeof e === "object" && e !== null ? (e as { cause?: unknown }).cause : undefined;
  return isModelError(wrapped) ? (wrapped as ModelError) : undefined;
}

function fromApiErrorStatus(e: InstanceType<typeof OpenAI.APIError>, make: ErrorMaker): ModelError {
  const status = e.status;
  if (status === 408) return make("timeout");
  if (status === 413) return make("context_overflow");
  if (typeof status === "number" && status >= 500) return make("server");
  if (typeof status === "number" && status >= 400) {
    return make(kindFromCode(e.code) ?? "invalid_request");
  }
  // No HTTP status: mid-stream error event
  return make(kindFromCode(e.code) ?? "server");
}

function fromOpenAIError(e: unknown, make: ErrorMaker): ModelError {
  if (e instanceof OpenAI.APIConnectionTimeoutError) return make("timeout");
  if (e instanceof OpenAI.APIConnectionError) return make("network");
  if (e instanceof OpenAI.RateLimitError) {
    // Quota exhaustion also returns 429, but retrying cannot help
    if (e.code === "insufficient_quota") return make("auth");
    const ms = retryAfterMs(e.headers);
    return make("rate_limited", ms !== undefined ? { retryAfterMs: ms } : undefined);
  }
  if (e instanceof OpenAI.AuthenticationError || e instanceof OpenAI.PermissionDeniedError) {
    return make("auth");
  }
  if (e instanceof OpenAI.BadRequestError) {
    return make(e.code === "context_length_exceeded" ? "context_overflow" : "invalid_request");
  }
  if (e instanceof OpenAI.InternalServerError) return make("server");
  if (e instanceof OpenAI.APIError) return fromApiErrorStatus(e, make);
  return make("server");
}

/**
 * Maps an SDK exception to ModelError using exception class, HTTP status, and structured error code.
 * Treats an already-aborted `signal` as aborted.
 */
export function toModelError(e: unknown, signal?: AbortSignal): ModelError {
  const existing = unwrapModelError(e);
  if (existing !== undefined) return existing;
  if (signal?.aborted || e instanceof OpenAI.APIUserAbortError) {
    return new ModelError("aborted", "Request aborted", { cause: e });
  }
  // The kernel's network rules refused an org's endpoint URL: retrying is useless. The message
  // names the host, never the URL's path or query
  const denied = netDenied(e);
  if (denied !== undefined) {
    return new ModelError(
      "invalid_request",
      `OpenAI: the request to ${denied.host || "the endpoint"} was refused by the platform's network rules: ${denied.message} Ask an administrator to check the endpoint URL.`,
      { cause: denied },
    );
  }
  const message = e instanceof Error ? e.message : String(e);
  const make: ErrorMaker = (kind, extra) =>
    new ModelError(kind, `OpenAI: ${message}`, { cause: e, ...extra });
  return fromOpenAIError(e, make);
}
