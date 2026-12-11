import { describe, expect, it } from "vitest";
import { BROKER_ONLY, createJPushProvider } from "../src/jpush.js";

/**
 * Delivery is brokered only: the provider reads the public application ids, never the master
 * secret, and works when the kernel withholds the credential fields from `ctx.config`.
 */
describe("push-jpush provider", () => {
  it("answers apps from the public application ids with the credentials withheld", async () => {
    const provider = createJPushProvider({
      appKey: undefined,
      masterSecret: undefined,
      applicationIds: ["com.example.app", 7, "com.example.beta"],
    });
    expect(await provider.apps()).toEqual(["com.example.app", "com.example.beta"]);
  });

  it("answers no apps rather than failing on a missing config", async () => {
    expect(await createJPushProvider(undefined).apps()).toEqual([]);
  });

  it("refuses the trusted send path with the broker message", async () => {
    await expect(
      createJPushProvider({ applicationIds: ["com.example.app"] }).send({
        registrations: [{ id: "r", platform: "android", appId: "com.example.app", token: "t" }],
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
});
