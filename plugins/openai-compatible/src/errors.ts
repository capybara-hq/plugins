import {
  isModelError,
  isNetDeniedError,
  ModelError,
  type ModelErrorKind,
  type NetDeniedError,
} from "@capybara-hq/plugin-sdk";
import OpenAI from "openai";

/*
 * 错误映射沿用 openai 插件（plugins/openai/src/errors.ts）的规则：只按 SDK 异常类、HTTP 状态码与
 * 结构化错误 `code` 判断，不匹配错误信息字符串。插件之间不互相 import，所以这里是一份改编的副本，
 * 另补兼容服务常见的状态码：402（DeepSeek 余额不足，重试无用）→ auth；503（DeepSeek「Server Overloaded」）→ overloaded。
 */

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

/** 按结构化错误 `code` 分类（OpenAI 风格的 code，兼容服务多数沿用）；未知 code 返回 null。 */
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
      return code.startsWith("invalid_") ? "invalid_request" : null;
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
  const cause = typeof e === "object" && e !== null ? (e as { cause?: unknown }).cause : undefined;
  return isModelError(cause) ? (cause as ModelError) : undefined;
}

function fromApiErrorStatus(e: InstanceType<typeof OpenAI.APIError>, make: ErrorMaker): ModelError {
  const status = e.status;
  if (status === 402) return make("auth");
  if (status === 408) return make("timeout");
  if (status === 413) return make("context_overflow");
  if (status === 503) return make("overloaded");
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
  if (e instanceof OpenAI.APIError) return fromApiErrorStatus(e, make);
  return make("server");
}

/**
 * Maps an SDK exception to ModelError. Treats an already-aborted `signal` as aborted.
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
      `OpenAI-compatible: the request to ${denied.host || "the endpoint"} was refused by the platform's network rules: ${denied.message} Ask an administrator to check the endpoint URL.`,
      { cause: denied },
    );
  }
  const message = e instanceof Error ? e.message : String(e);
  const make: ErrorMaker = (kind, extra) =>
    new ModelError(kind, `OpenAI-compatible: ${message}`, { cause: e, ...extra });
  return fromOpenAIError(e, make);
}
