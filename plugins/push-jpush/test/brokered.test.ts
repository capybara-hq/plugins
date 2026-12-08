import {
  PUSH_TOKEN_PLACEHOLDER,
  type PushAppsRequest,
  type PushDeliveryEndpoint,
  type PushMessage,
  type PushRegistrationReference,
  permissionKeys,
  pushDeliveryKey,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import jpush from "../src/index.js";
import { createJPushBrokered, pushBody } from "../src/jpush.js";

// The kernel projects public leaf fields by dotted path and secrets as presence flags only.
const config: PushAppsRequest = {
  publicConfig: {
    appKey: "app-key",
    applicationIds: ["com.example.app"],
    "xiaomi.channelId": "mi-1",
    "oppo.category": "IM",
    "oppo.notifyLevel": 16,
    "huawei.category": "IM",
  },
  credentialPresent: { masterSecret: true },
};
const message: PushMessage = {
  title: "T",
  body: "B",
  path: "/c/1",
  threadId: "th",
  collapseId: "col-1",
  origin: "https://cap.example",
};
const registration = {
  id: "r1",
  platform: "android",
  appId: "com.example.app",
  handle: "h",
} as PushRegistrationReference;
const signal = new AbortController().signal;
const brokered = createJPushBrokered();
const endpoints = (jpush.permissions?.pushDelivery ?? []) as PushDeliveryEndpoint[];

describe("push-jpush delivery endpoint", () => {
  it("declares /v3/push with the registration id in the body and Basic credentials", () => {
    expect(endpoints).toEqual([
      expect.objectContaining({
        id: "push",
        origin: "https://api.jpush.cn",
        method: "POST",
        path: "/v3/push",
        token: { kind: "body-field", pointer: "/audience/registration_id/0" },
        credential: { scheme: "basic", userField: "appKey", passwordField: "masterSecret" },
      }),
    ]);
    const [endpoint] = endpoints;
    if (!endpoint) throw new Error("no endpoint");
    expect(permissionKeys({ permissions: { pushDelivery: endpoints } })).toContain(
      pushDeliveryKey(endpoint),
    );
  });
});

describe("push-jpush brokered provider", () => {
  it("lists the public application ids", async () => {
    expect(await brokered.apps(config)).toEqual(["com.example.app"]);
  });

  it("builds the trusted body with the vendor fields and one token placeholder", async () => {
    const t = await brokered.template({ registration, message, config, signal });
    expect(t).toEqual({
      endpointId: "push",
      origin: "https://api.jpush.cn",
      method: "POST",
      path: "/v3/push",
      body: pushBody(
        {
          xiaomi: { channelId: "mi-1" },
          oppo: { category: "IM", notifyLevel: 16 },
          huawei: { category: "IM" },
        },
        PUSH_TOKEN_PLACEHOLDER,
        message,
      ),
    });
    expect(JSON.stringify(t).split(PUSH_TOKEN_PLACEHOLDER)).toHaveLength(2);
    expect(JSON.stringify(t)).not.toMatch(/authorization|basic|app-key/i);
  });

  it.each([
    [200, '{"sendno":"0","msg_id":"1"}', [], { status: "delivered" }],
    [400, '{"error":{"code":1011,"message":"cannot find user"}}', [], { status: "unregistered" }],
    [
      400,
      '{"error":{"code":1003,"message":"registration_id is invalid"}}',
      [],
      { status: "unregistered" },
    ],
    [
      400,
      '{"error":{"code":1003,"message":"oppo channel_id invalid"}}',
      [],
      { status: "failed", kind: "transient" },
    ],
    [401, '{"error":{"code":1004,"message":"x"}}', [], { status: "failed", kind: "auth" }],
    [
      429,
      '{"error":{"code":2002,"message":"x"}}',
      [["x-rate-limit-reset", "30"]],
      { status: "failed", kind: "rate_limited", retryAfterMs: 30_000 },
    ],
    [503, "[REDACTED]", [], { status: "failed", kind: "transient" }],
  ] as const)("classifies %i %s", async (status, body, headers, expected) => {
    const result = await brokered.classify({
      registration,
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
