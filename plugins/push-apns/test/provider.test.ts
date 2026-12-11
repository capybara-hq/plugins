import { describe, expect, it } from "vitest";
import apns from "../src/index.js";
import { BROKER_ONLY, createApnsProvider } from "../src/send.js";

/**
 * Delivery is brokered only: the provider reads the public bundles, never the signing key, and
 * works when the kernel withholds the credential fields from `ctx.config`.
 */
describe("push-apns provider", () => {
  const bundles = [
    { bundleId: "com.example.app", environment: "production" },
    { bundleId: "com.example.beta", environment: "sandbox" },
    { bundleId: "com.example.app", environment: "sandbox" },
  ];

  it("answers apps from the public bundles with the credentials withheld", async () => {
    const provider = createApnsProvider({
      config: { key: undefined, keyId: undefined, teamId: undefined, bundles },
    });
    expect(await provider.apps()).toEqual(["com.example.app", "com.example.beta"]);
    expect(
      await provider.brokered?.apps({ publicConfig: { bundles }, credentialPresent: {} }),
    ).toEqual(["com.example.app", "com.example.beta"]);
  });

  it("answers no apps rather than failing on a config without bundles", async () => {
    expect(await createApnsProvider({ config: undefined }).apps()).toEqual([]);
  });

  it("refuses the trusted send path with the broker message", async () => {
    const provider = createApnsProvider({ config: { bundles } });
    await expect(
      provider.send({
        registrations: [{ id: "r", platform: "ios", appId: "com.example.app", token: "t" }],
        message: {
          title: "t",
          body: "b",
          threadId: "c",
          path: "/",
          origin: "https://cap.example",
          collapseId: "x",
        },
        signal: new AbortController().signal,
      } as never),
    ).rejects.toThrow(BROKER_ONLY);
  });

  it("declares no setup check, no kv and no raw egress", () => {
    const permissions = apns.permissions ?? {};
    expect(permissions).not.toHaveProperty("setupChecks");
    expect(permissions).not.toHaveProperty("kv");
    expect(permissions).not.toHaveProperty("fullAccess");
    expect(permissions.pushDelivery?.map((e) => e.id)).toEqual(["production", "sandbox"]);
  });
});
