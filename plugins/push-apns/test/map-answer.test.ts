import { describe, expect, it } from "vitest";
import { mapApnsAnswer } from "../src/send.js";

describe("mapApnsAnswer: one case per row", () => {
  it.each([
    [200, undefined, { status: "delivered" }],
    [410, "Unregistered", { status: "unregistered" }],
    [410, undefined, { status: "unregistered" }],
    [400, "BadDeviceToken", { status: "unregistered" }],
    [400, "Unregistered", { status: "unregistered" }],
    [403, "InvalidProviderToken", { status: "failed", kind: "auth" }],
    [400, "DeviceTokenNotForTopic", { status: "failed", kind: "auth" }],
    [400, "TopicDisallowed", { status: "failed", kind: "auth" }],
    [400, "BadTopic", { status: "failed", kind: "auth" }],
    [400, "MissingTopic", { status: "failed", kind: "auth" }],
    [403, "ExpiredProviderToken", { status: "failed", kind: "transient" }],
    [429, "TooManyRequests", { status: "failed", kind: "rate_limited" }],
    [429, "TooManyProviderTokenUpdates", { status: "failed", kind: "rate_limited" }],
    [500, "InternalServerError", { status: "failed", kind: "transient" }],
    [503, "ServiceUnavailable", { status: "failed", kind: "transient" }],
  ] as const)("%i %s", (status, reason, expected) => {
    const result = mapApnsAnswer({ status, reason, retryAfter: undefined });
    expect(result).toMatchObject(expected);
    if (result.status === "failed") expect(result.message).toContain(String(status));
  });

  it("ExpiredProviderToken says to check the server clock", () => {
    const result = mapApnsAnswer({
      status: 403,
      reason: "ExpiredProviderToken",
      retryAfter: undefined,
    });
    expect(result.status === "failed" && result.message).toMatch(/clock/);
  });

  it("passes a 429 Retry-After on as retryAfterMs, capped at an hour", () => {
    expect(mapApnsAnswer({ status: 429, reason: undefined, retryAfter: "30" })).toMatchObject({
      retryAfterMs: 30_000,
    });
    expect(mapApnsAnswer({ status: 429, reason: undefined, retryAfter: "99999" })).toMatchObject({
      retryAfterMs: 3_600_000,
    });
  });

  it("names only a well-formed reason code in the message", () => {
    const result = mapApnsAnswer({
      status: 500,
      reason: "<script>tok=abc</script>",
      retryAfter: undefined,
    });
    expect(result.status === "failed" && result.message).not.toContain("tok=abc");
  });
});
