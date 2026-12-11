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

/**
 * push-jpush through a real kernel (in process, api + worker): the extension loads, provides
 * `push-provider@1`, and a person can register an Android device for an application id of the
 * public config. Delivery is brokered only; an in-process kernel delivers it through its push
 * broker from core's in-process brokered push onward (core#1765), which core's tests cover.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const TOKEN = "1a0018970af5e4a8a8b";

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
          "push-jpush": {
            appKey: "app-key",
            masterSecret: "master-secret",
            applicationIds: ["com.example.app"],
          },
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

describe("push-jpush in a kernel", () => {
  it("registers a device for an application id of the public config", async () => {
    await createLocalAccount(kernelDb(raw), "owner");
    const owner = await login(k, "owner");
    const reg = await owner({
      method: "POST",
      url: "/api/v1/me/push-registrations",
      payload: {
        platform: "android",
        appId: "com.example.app",
        provider: "push-jpush",
        token: TOKEN,
        locale: "en",
        deviceName: "Phone",
      },
    });
    expect(reg.statusCode, reg.body).toBeLessThan(300);
    expect(reg.body).not.toContain(TOKEN);
  });
});
