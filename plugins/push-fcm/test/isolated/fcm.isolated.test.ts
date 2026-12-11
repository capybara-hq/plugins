import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type IsolationStack, startIsolationStack } from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pushThroughPublicApi, startVendorFake } from "./isolated-push.js";

/**
 * push-fcm on the real isolated tier (@capybara-hq/testing/isolation, plan P2.1): an inbox item
 * made through the public API is delivered by the kernel's push broker. The broker signs the
 * service account's assertion, exchanges it at the reviewed `oauth2.googleapis.com/token` and sends
 * the reviewed `fcm.googleapis.com` request with the access token, the project id and the device
 * token placed; the isolated extension sees none of them. The net seam maps both reviewed origins
 * (443) to a local TLS fake. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "push-fcm";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const PROJECT = "acme-push";
const APP_ID = "com.example.app";
const DEVICE_TOKEN = "fcm-device-token-isolated-1";
const ACCESS_TOKEN = "ya29.isolated-access-token";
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

/** Whether a compact JWS (RS256) verifies with `publicKeyPem`. */
function verifiesRs256(jws: string, publicKeyPem: string): boolean {
  const [header, payload, signature] = jws.split(".");
  if (!header || !payload || !signature) return false;
  return createVerify("RSA-SHA256")
    .update(`${header}.${payload}`)
    .verify(createPublicKey(publicKeyPem), Buffer.from(signature, "base64url"));
}

describe.skipIf(!configured)("push-fcm on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "fcm-isolated-"));
  });

  afterAll(async () => {
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("delivers through the kernel's push broker: exchange, then send with the placed token", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const serviceAccount = JSON.stringify({
      type: "service_account",
      project_id: PROJECT,
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      client_email: `push@${PROJECT}.iam.gserviceaccount.com`,
    });
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const fake = await startVendorFake(["oauth2.googleapis.com", "fcm.googleapis.com"], (req) => {
      if (req.host === "oauth2.googleapis.com" && req.path === "/token") {
        return {
          status: 200,
          body: JSON.stringify({
            access_token: ACCESS_TOKEN,
            expires_in: 3600,
            token_type: "Bearer",
          }),
        };
      }
      return { status: 200, body: JSON.stringify({ name: `projects/${PROJECT}/messages/1` }) };
    });
    try {
      const sends = () => fake.requests.filter((r) => r.host === "fcm.googleapis.com");
      await pushThroughPublicApi({
        stack,
        work,
        pluginDir: PLUGIN_DIR,
        plugin: PLUGIN,
        origins: ["oauth2.googleapis.com", "fcm.googleapis.com"],
        fake,
        config: { serviceAccount, applicationIds: [APP_ID] },
        device: { platform: "android", appId: APP_ID, token: DEVICE_TOKEN },
        delivered: () => sends().length > 0,
      });
      const exchange = fake.requests.find((r) => r.host === "oauth2.googleapis.com");
      expect(exchange?.method).toBe("POST");
      const form = new URLSearchParams(exchange?.body ?? "");
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      // the assertion is signed with the service account's key, which only the kernel holds
      expect(verifiesRs256(form.get("assertion") ?? "", publicPem)).toBe(true);
      const [send] = sends();
      expect(send?.method).toBe("POST");
      expect(send?.path).toBe(`/v1/projects/${PROJECT}/messages:send`);
      expect(send?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(
        (JSON.parse(send?.body ?? "{}") as { message?: { token?: string } }).message?.token,
      ).toBe(DEVICE_TOKEN);
    } finally {
      await fake.close();
    }
  });
});
