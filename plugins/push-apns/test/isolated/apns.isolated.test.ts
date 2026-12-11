import { createVerify, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type IsolationStack, startIsolationStack } from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pushThroughPublicApi, startVendorFake } from "./isolated-push.js";

/**
 * push-apns on the real isolated tier (@capybara-hq/testing/isolation, plan P2.1): an inbox item
 * made through the public API is delivered by the kernel's push broker, which signs the ES256
 * provider token from the `.p8` key and sends the reviewed sandbox request
 * (`POST https://api.sandbox.push.apple.com/3/device/<token>`, HTTP/2) with the device token placed
 * in the path; the isolated extension sees neither. The net seam maps the reviewed origin (443) to a
 * local TLS fake. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "push-apns";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const BUNDLE_ID = "com.example.app";
const DEVICE_TOKEN = "a".repeat(64);
const KEY_ID = "ABC123DEFG";
const TEAM_ID = "TEAM123456";
const SANDBOX = "api.sandbox.push.apple.com";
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

/** The header and claims of a compact JWS (ES256) when it verifies with `publicKey`, else undefined. */
function verifiedEs256(
  jws: string,
  publicKey: KeyObject,
): { header: Record<string, unknown>; claims: Record<string, unknown> } | undefined {
  const [header, payload, signature] = jws.split(".");
  if (!header || !payload || !signature) return undefined;
  const ok = createVerify("SHA256")
    .update(`${header}.${payload}`)
    .verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  if (!ok) return undefined;
  const json = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  return { header: json(header), claims: json(payload) };
}

describe.skipIf(!configured)("push-apns on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "apns-isolated-"));
  });

  afterAll(async () => {
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("delivers through the kernel's push broker with a provider token it signed", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const fake = await startVendorFake([SANDBOX], () => ({
      status: 200,
      headers: { "apns-id": "00000000-0000-0000-0000-000000000001" },
      body: "",
    }));
    try {
      await pushThroughPublicApi({
        stack,
        work,
        pluginDir: PLUGIN_DIR,
        plugin: PLUGIN,
        origins: [SANDBOX],
        fake,
        config: {
          key,
          keyId: KEY_ID,
          teamId: TEAM_ID,
          bundles: [{ bundleId: BUNDLE_ID, environment: "sandbox" }],
        },
        device: { platform: "ios", appId: BUNDLE_ID, token: DEVICE_TOKEN },
        delivered: () => fake.requests.length > 0,
      });
      const [send] = fake.requests;
      expect(send?.host).toBe(SANDBOX);
      expect(send?.method).toBe("POST");
      expect(send?.path).toBe(`/3/device/${DEVICE_TOKEN}`);
      expect(send?.headers["apns-topic"]).toBe(BUNDLE_ID);
      const authorization = String(send?.headers.authorization ?? "");
      // the authorization scheme is case-insensitive (RFC 9110); Apple documents `bearer`
      const scheme = /^bearer (.+)$/i.exec(authorization);
      expect(scheme).not.toBeNull();
      // signed with the .p8 key, which only the kernel holds
      const token = verifiedEs256(scheme?.[1] ?? "", publicKey);
      expect(token?.header).toMatchObject({ alg: "ES256", kid: KEY_ID });
      expect(token?.claims).toMatchObject({ iss: TEAM_ID });
    } finally {
      await fake.close();
    }
  });
});
