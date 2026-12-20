import { EXTERNAL_EVENT_LIMITS, type ExternalTurnFailureCode } from "@capybara-hq/plugin-sdk";
import { lastLine } from "./drivers/process.js";

/** Keep internal exception messages separate from optional vendor detail. */
export class LaunchError extends Error {
  constructor(
    message: string,
    readonly failureCode: ExternalTurnFailureCode = "start_failed",
    readonly diagnostic?: string,
  ) {
    super(message);
  }
}

/** Used only for presentation. Never grants access or changes login evidence. */
export function vendorFailure(
  message: string,
  fallback: ExternalTurnFailureCode = "other",
): LaunchError {
  message = vendorDiagnostic(message);
  let code = fallback;
  if (
    /not logged in|auth_required|authentication required|please (sign|log) ?in|login required/i.test(
      message,
    )
  )
    code = "not_logged_in";
  else if (/rate[ _-]?limit|too many requests|\b429\b/i.test(message)) code = "rate_limit";
  else if (/quota|usage limit|insufficient credits/i.test(message)) code = "quota";
  else if (/policy|blocked by (?:an? )?admin/i.test(message)) code = "policy";
  else if (/network|ECONNRESET|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|fetch failed/i.test(message))
    code = "network";
  else if (
    /no conversation found|unknown (thread|session)|(?:thread|session) not found/i.test(message)
  )
    code = "resume_failed";
  return new LaunchError(message, code, message);
}

export function failureFields(cause: unknown, fallback: ExternalTurnFailureCode) {
  if (cause instanceof LaunchError)
    return { code: cause.failureCode, ...(cause.diagnostic && { diagnostic: cause.diagnostic }) };
  return { code: fallback };
}

// The SDK masks inside parseExternalEvents, after enforcing its byte limit.
// Mask full values first so clipping never hides a delimiter or expands the result.
export function vendorDiagnostic(text: string): string {
  const line = lastLine(text.replace(/[\r\u2028\u2029]/g, "\n"), text.length);
  const clean = line
    .replace(/(\b(?:authorization|cookie)\s*:\s*).*/gi, "$1[REDACTED]")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [REDACTED]")
    .replace(
      /((?:api[-_]?key|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|password|passwd|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^&\s,;]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|eyJ)[\w.-]+/gi, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}/g, "[REDACTED]")
    .trim();
  const bytes = new Uint8Array(EXTERNAL_EVENT_LIMITS.diagnosticBytes);
  const { written } = new TextEncoder().encodeInto(clean, bytes);
  return new TextDecoder().decode(bytes.subarray(0, written));
}
