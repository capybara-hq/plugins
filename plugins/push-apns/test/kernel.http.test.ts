import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  kernelDb,
  login,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  type TestKernel,
  testKernelConfig,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testConfig, testSigningKey } from "./helpers.js";

/**
 * push-apns through a real kernel (in process, api + worker): the extension loads, provides
 * `push-provider@1`, and a person can register an iOS device for a bundle of the public config.
 * Delivery is brokered only; an in-process kernel delivers it through its push broker from core's
 * in-process brokered push onward (core#1765), which the kernel tests there cover end to end.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const APP_ID = "com.example.app";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startTestKernel(
    testKernelConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [PLUGIN_DIR],
        roles: ["api", "worker"],
        http: { port: 0, publicUrl: "https://cap.example" },
        extensionConfig: {
          "push-apns": testConfig(testSigningKey().pem, {
            bundles: [{ bundleId: APP_ID, environment: "production" }],
          }),
        },
      },
    ),
    { resolveFrom: PLUGIN_DIR },
  );
  raw = createDb(pgc.url, 3);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("push-apns in a kernel", () => {
  it("registers a device for a bundle of the public config", async () => {
    await createLocalAccount(kernelDb(raw), "owner");
    const owner = await login(k, "owner");
    const register = (appId: string) =>
      owner({
        method: "POST",
        url: "/api/v1/me/push-registrations",
        payload: {
          platform: "ios",
          appId,
          provider: "push-apns",
          token: "a".repeat(64),
          locale: "en",
          deviceName: "iPhone",
        },
      });
    const ok = await register(APP_ID);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect(ok.body).not.toContain("a".repeat(64));
  });
});
