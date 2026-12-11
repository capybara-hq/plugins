import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type IsolationStack, startIsolationStack } from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pushThroughPublicApi, startVendorFake } from "./isolated-push.js";

/**
 * push-jpush on the real isolated tier (@capybara-hq/testing/isolation, plan P2.1): an inbox item
 * made through the public API is delivered by the kernel's push broker, which sends the reviewed
 * `POST https://api.jpush.cn/v3/push` with HTTP Basic `appKey:masterSecret` and the registration id
 * placed in the body; the isolated extension sees neither. The net seam maps the reviewed origin
 * (443) to a local TLS fake. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "push-jpush";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const APP_ID = "com.example.app";
const REGISTRATION_ID = "jpush-registration-isolated-1";
const APP_KEY = "isolated-app-key";
const MASTER_SECRET = "isolated-master-secret";
const engineSocket = process.env.CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET;
const stateDir = process.env.CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY;
const configured = engineSocket !== undefined && stateDir !== undefined;

describe.runIf(process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" && !configured)(
  "the isolated tier is required",
  () => {
    it("is configured", () => {
      throw new Error(
        "CAPYBARA_TEST_REQUIRE_ISOLATION=1 but CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET or _STATE_DIRECTORY is unset",
      );
    });
  },
);

describe.skipIf(!configured)("push-jpush on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "jpush-isolated-"));
  });

  afterAll(async () => {
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("delivers through the kernel's push broker with Basic credentials and the placed id", async () => {
    const fake = await startVendorFake(["api.jpush.cn"], () => ({
      status: 200,
      body: JSON.stringify({ sendno: "0", msg_id: "1" }),
    }));
    try {
      await pushThroughPublicApi({
        stack,
        work,
        pluginDir: PLUGIN_DIR,
        plugin: PLUGIN,
        origins: ["api.jpush.cn"],
        fake,
        config: { appKey: APP_KEY, masterSecret: MASTER_SECRET, applicationIds: [APP_ID] },
        device: { platform: "android", appId: APP_ID, token: REGISTRATION_ID },
        delivered: () => fake.requests.length > 0,
      });
      const [send] = fake.requests;
      expect(send?.host).toBe("api.jpush.cn");
      expect(send?.method).toBe("POST");
      expect(send?.path).toBe("/v3/push");
      expect(send?.headers.authorization).toBe(
        `Basic ${Buffer.from(`${APP_KEY}:${MASTER_SECRET}`).toString("base64")}`,
      );
      const body = JSON.parse(send?.body ?? "{}") as {
        audience?: { registration_id?: string[] };
      };
      expect(body.audience?.registration_id).toEqual([REGISTRATION_ID]);
    } finally {
      await fake.close();
    }
  });
});
