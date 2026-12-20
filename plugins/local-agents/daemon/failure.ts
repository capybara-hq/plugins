import type { ExternalTurnFailureCode } from "@capybara-hq/plugin-sdk";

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

// The SDK recognizes URL credentials by the trailing @. Mask the authority before
// clipping so the cut cannot hide that delimiter from the SDK.
export function maskUrlCredentials(text: string) {
  return text.replace(/(https?:\/\/)[^\s/]+@/gi, "$1[REDACTED]@");
}
