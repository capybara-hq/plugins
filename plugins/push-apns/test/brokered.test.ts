import {
  type BrokeredPushProvider,
  PUSH_TOKEN_PLACEHOLDER,
  type PushAppsRequest,
  type PushDeliveryEndpoint,
  type PushMessage,
  type PushRegistrationReference,
  permissionKeys,
  pushDeliveryKey,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import apns from "../src/index.js";
import { APPLE_ORIGINS, createApnsBrokered } from "../src/send.js";

const config: PushAppsRequest = {
  publicConfig: {
    keyId: "ABC123DEFG",
    teamId: "TEAM123456",
    bundles: [
      { bundleId: "com.example.app", environment: "production" },
      { bundleId: "com.example.dev", environment: "sandbox" },
      { bundleId: "com.example.app", environment: "sandbox" },
    ],
  },
  credentialPresent: { key: true },
};
const message: PushMessage = {
  title: "T",
  body: "B",
  path: "/c/1",
  threadId: "th",
  collapseId: "col-1",
  badge: 3,
  origin: "https://cap.example",
};
const registration = (appId: string): PushRegistrationReference =>
  ({ id: "r1", platform: "ios", appId, handle: "h" }) as PushRegistrationReference;
const signal = new AbortController().signal;
const NOW = 1_800_000_000_000;
const brokered: BrokeredPushProvider = createApnsBrokered({ now: () => NOW });

const endpoints = (apns.permissions?.pushDelivery ?? []) as PushDeliveryEndpoint[];

describe("push-apns delivery endpoints", () => {
  it("declares production and sandbox with the token in the path and the .p8 key", () => {
    expect(endpoints.map(({ id, origin }) => [id, origin])).toEqual([
      ["production", APPLE_ORIGINS.production],
      ["sandbox", APPLE_ORIGINS.sandbox],
    ]);
    for (const e of endpoints) {
      expect(e).toMatchObject({
        method: "POST",
        path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}`,
        token: { kind: "path-segment" },
        credential: {
          scheme: "apns-provider-token",
          privateKeyField: "key",
          teamIdField: "teamId",
          keyIdField: "keyId",
        },
      });
    }
    const keys = permissionKeys({ permissions: { pushDelivery: endpoints } });
    for (const e of endpoints) expect(keys).toContain(pushDeliveryKey(e));
  });
});

describe("push-apns brokered provider", () => {
  it("lists each bundle id once from the public config", async () => {
    expect(await brokered.apps(config)).toEqual(["com.example.app", "com.example.dev"]);
  });

  it("builds an uncredentialed template for the bundle's environment", async () => {
    const prod = await brokered.template({
      registration: registration("com.example.app"),
      message,
      config,
      signal,
    });
    expect(prod).toEqual({
      endpointId: "production",
      origin: APPLE_ORIGINS.production,
      method: "POST",
      path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}`,
      headers: [
        ["apns-topic", "com.example.app"],
        ["apns-push-type", "alert"],
        ["apns-priority", "10"],
        ["apns-expiration", String(NOW / 1000 + 86_400)],
        ["apns-collapse-id", "col-1"],
      ],
      body: {
        aps: {
          alert: { title: "T", body: "B" },
          "thread-id": "th",
          sound: "default",
          badge: 3,
        },
        path: "/c/1",
        origin: "https://cap.example",
      },
    });
    const dev = await brokered.template({
      registration: registration("com.example.dev"),
      message,
      config,
      signal,
    });
    expect(dev).toMatchObject({ endpointId: "sandbox", origin: APPLE_ORIGINS.sandbox });
    expect(JSON.stringify([prod, dev])).not.toMatch(/authorization|bearer/i);
  });

  it("refuses an app id no bundle covers with an auth error", async () => {
    await expect(
      brokered.template({ registration: registration("com.other"), message, config, signal }),
    ).rejects.toMatchObject({ kind: "auth" });
  });

  it.each([
    [200, "", [], { status: "delivered" }],
    [410, '{"reason":"Unregistered"}', [], { status: "unregistered" }],
    [400, '{"reason":"BadDeviceToken"}', [], { status: "unregistered" }],
    [403, '{"reason":"InvalidProviderToken"}', [], { status: "failed", kind: "auth" }],
    [403, '{"reason":"ExpiredProviderToken"}', [], { status: "failed", kind: "transient" }],
    [400, '{"reason":"DeviceTokenNotForTopic"}', [], { status: "failed", kind: "auth" }],
    [
      429,
      '{"reason":"TooManyRequests"}',
      [["retry-after", "7"]],
      { status: "failed", kind: "rate_limited", retryAfterMs: 7000 },
    ],
    [503, "[REDACTED]", [], { status: "failed", kind: "transient" }],
  ] as const)("classifies %i %s", async (status, body, headers, expected) => {
    const result = await brokered.classify({
      registration: registration("com.example.app"),
      response: {
        status,
        body,
        headers: headers as unknown as readonly (readonly [string, string])[],
      },
      signal,
    });
    expect(result).toMatchObject({ registrationId: "r1", ...expected });
  });
});
