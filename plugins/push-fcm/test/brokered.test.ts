import {
  PUSH_PROJECT_PLACEHOLDER,
  PUSH_TOKEN_PLACEHOLDER,
  type PushAppsRequest,
  type PushDeliveryEndpoint,
  type PushMessage,
  type PushRegistrationReference,
  permissionKeys,
  pushDeliveryKey,
  pushExchangeKey,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import fcm from "../src/index.js";
import {
  BROKERED_ONLY,
  createFcmBrokered,
  fcmRequestBody,
  makeFcmProvider,
} from "../src/provider.js";

const config: PushAppsRequest = {
  publicConfig: { applicationIds: ["com.example.app", "com.example.other"] },
  credentialPresent: { serviceAccount: true },
};
const message: PushMessage = {
  title: "T",
  body: "B",
  path: "/c/1",
  threadId: "th",
  collapseId: "col-1",
  badge: 2,
  origin: "https://cap.example",
};
const registration = {
  id: "r1",
  platform: "android",
  appId: "com.example.app",
  handle: "h",
} as PushRegistrationReference;
const signal = new AbortController().signal;
const brokered = createFcmBrokered();
const endpoints = (fcm.permissions?.pushDelivery ?? []) as PushDeliveryEndpoint[];

describe("push-fcm delivery endpoint", () => {
  it("declares messages:send with the token in the body and the service account exchange", () => {
    expect(endpoints).toEqual([
      expect.objectContaining({
        id: "messages",
        origin: "https://fcm.googleapis.com",
        method: "POST",
        path: `/v1/projects/${PUSH_PROJECT_PLACEHOLDER}/messages:send`,
        token: { kind: "body-field", pointer: "/message/token" },
        credential: {
          scheme: "google-service-account",
          accountField: "serviceAccount",
          exchange: {
            origin: "https://oauth2.googleapis.com",
            path: "/token",
            scope: "https://www.googleapis.com/auth/firebase.messaging",
          },
        },
      }),
    ]);
    const [endpoint] = endpoints;
    if (!endpoint) throw new Error("no endpoint");
    const keys = permissionKeys({ permissions: { pushDelivery: endpoints } });
    expect(keys).toContain(pushDeliveryKey(endpoint));
    expect(keys).toContain(pushExchangeKey(endpoint));
  });
});

describe("push-fcm brokered provider", () => {
  it("lists the public application ids", async () => {
    expect(await brokered.apps(config)).toEqual(["com.example.app", "com.example.other"]);
  });

  it("builds the trusted body with the token placeholder and no credentials", async () => {
    const t = await brokered.template({ registration, message, config, signal });
    expect(t).toEqual({
      endpointId: "messages",
      origin: "https://fcm.googleapis.com",
      method: "POST",
      path: `/v1/projects/${PUSH_PROJECT_PLACEHOLDER}/messages:send`,
      body: fcmRequestBody(PUSH_TOKEN_PLACEHOLDER, message),
    });
    expect(JSON.stringify(t).split(PUSH_TOKEN_PLACEHOLDER)).toHaveLength(2);
    expect(JSON.stringify(t)).not.toMatch(/authorization|bearer/i);
  });

  it.each([
    [200, '{"name":"projects/p/messages/1"}', [], { status: "delivered" }],
    [
      404,
      '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}',
      [],
      { status: "unregistered" },
    ],
    [
      400,
      '{"error":{"status":"INVALID_ARGUMENT","details":[{"fieldViolations":[{"field":"message.token"}]}]}}',
      [],
      { status: "unregistered" },
    ],
    [401, '{"error":{"status":"UNAUTHENTICATED"}}', [], { status: "failed", kind: "auth" }],
    [403, '{"error":{"status":"PERMISSION_DENIED"}}', [], { status: "failed", kind: "auth" }],
    [
      429,
      '{"error":{"status":"RESOURCE_EXHAUSTED"}}',
      [["retry-after", "5"]],
      { status: "failed", kind: "rate_limited", retryAfterMs: 5000 },
    ],
    [503, "[REDACTED]", [], { status: "failed", kind: "transient" }],
  ] as const)("classifies %i", async (status, body, headers, expected) => {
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

describe("push-fcm without credentials in the extension", () => {
  it("sets up and lists the public application ids with no service account in ctx.config", () => {
    const provider = makeFcmProvider({ applicationIds: ["com.example.app"] });
    expect(provider.apps()).toEqual(["com.example.app"]);
    expect(makeFcmProvider(undefined).apps()).toEqual([]);
  });

  it("refuses the in-process send: delivery goes through the kernel's push broker", async () => {
    const provider = makeFcmProvider({ applicationIds: ["com.example.app"] });
    await expect(provider.send({ registrations: [], message, signal })).rejects.toThrow(
      BROKERED_ONLY,
    );
    expect(BROKERED_ONLY).not.toMatch(/token|secret|key/i);
  });

  it("declares no setup check, kv or raw egress", () => {
    expect(fcm.permissions?.setupChecks).toBeUndefined();
    expect(fcm.permissions?.kv).toBeUndefined();
    expect(fcm.permissions?.fullAccess).toBeUndefined();
  });

  it.each([
    [404, '{"error":{"status":"NOT_FOUND"}}', { status: "failed", kind: "auth" }],
    [
      401,
      '{"error":{"status":"UNAUTHENTICATED","details":[{"errorCode":"THIRD_PARTY_AUTH_ERROR"}]}}',
      { status: "failed", kind: "auth" },
    ],
    [400, '{"error":{"status":"INVALID_ARGUMENT"}}', { status: "failed", kind: "transient" }],
    [502, "not json", { status: "failed", kind: "transient" }],
  ] as const)("classifies %i %s", async (status, body, expected) => {
    const result = await createFcmBrokered().classify({
      registration,
      response: { status, body, headers: [] },
      signal,
    });
    expect(result).toMatchObject({ registrationId: "r1", ...expected });
  });
});
