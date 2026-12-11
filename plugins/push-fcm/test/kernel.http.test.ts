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
import { serviceAccountJson } from "./keys.js";

/**
 * push-fcm loaded by a real kernel (one in-process kernel, api + worker): it registers
 * `push-provider@1`, and the kernel admits a device registration only for an application id of the
 * public config (`apps()`, read without the service account). Delivery is brokered only: an
 * end-to-end in-process send needs a kernel that brokers in-process push delivery (core#1765);
 * the request the broker sends is covered by test/brokered.test.ts.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const FCM = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const APP_ID = "com.example.app";
const DEVICE_TOKEN = "fcm-device-token-kernel-1";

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
        extensions: [FCM],
        roles: ["api", "worker"],
        http: { port: 0, publicUrl: "https://cap.example" },
        extensionConfig: {
          "push-fcm": { serviceAccount: serviceAccountJson(), applicationIds: [APP_ID] },
        },
      },
    ),
    { resolveFrom: PLUGIN_DIR },
  );
  raw = createDb(pgc.url, 3);
}, 120_000);

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("push-fcm in a kernel", () => {
  it("covers exactly the configured application ids", async () => {
    await createLocalAccount(kernelDb(raw), "owner");
    const owner = await login(k, "owner");
    const register = (appId: string) =>
      owner({
        method: "POST",
        url: "/api/v1/me/push-registrations",
        payload: {
          platform: "android",
          appId,
          provider: "push-fcm",
          token: DEVICE_TOKEN,
          locale: "en",
          deviceName: "Pixel",
        },
      });
    const covered = await register(APP_ID);
    expect(covered.statusCode, covered.body).toBeLessThan(300);
    expect(covered.body).not.toContain(DEVICE_TOKEN);
    const other = await register("com.example.other");
    expect(other.statusCode, other.body).toBe(422);
    expect(other.body).toContain("push.provider_unavailable");
  });
});
