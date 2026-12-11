import type { IdentityPolicyProbe, SetupCheckArgs } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { clientCheck, discoveryCheck } from "../src/setup-checks.js";

/**
 * An isolated revision's checks: the kernel probes the reviewed policy with the secret it holds
 * (`ctx.net.probeIdentityPolicy()`); the checks only map its closed codes and make no request.
 */
const args = {
  orgId: null,
  config: { clientId: "client" },
  locale: "en",
  mode: null,
  target: { kind: "extension-deployment", plugin: "google" },
  signal: new AbortController().signal,
} as unknown as SetupCheckArgs;

const ok: IdentityPolicyProbe = {
  client: { status: "ok", code: "invalid_grant" },
  discovery: { status: "ok", code: "match", mismatched: [] },
};
const run = async (
  check: typeof clientCheck | typeof discoveryCheck,
  answer: Partial<IdentityPolicyProbe> | Error,
) => {
  const http = vi.fn(async () => {
    throw new Error("an isolated check makes no request of its own");
  });
  const probe = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return { ...ok, ...answer };
  });
  const result = await check(http, probe).run(args);
  expect(http).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(1);
  return result;
};

describe("google-client in an isolated revision", () => {
  it.each([
    ["invalid_grant", "ok", undefined],
    ["invalid_client", "failing", "invalid_client"],
    ["unauthorized_client", "failing", "unauthorized_client"],
    ["unauthorized", "failing", "HTTP 401"],
    ["network", "unknown", "Could not reach"],
    ["rate_limited", "unknown", "too often"],
    ["unexpected_response", "unknown", "unexpected"],
  ] as const)("maps %s to %s", async (code, status, text) => {
    const result = await run(clientCheck, { client: { status, code } });
    expect(result.status).toBe(status);
    if (text !== undefined) expect(result.reason?.en).toContain(text);
    if (status === "failing") expect(result.fix).toBeDefined();
  });

  it("is unknown, without detail, when the kernel refuses the probe", async () => {
    const result = await run(clientCheck, new Error("Isolated RPC call refused"));
    expect(result.status).toBe("unknown");
    expect(result.reason?.en).not.toContain("refused");
  });
});

describe("google-discovery in an isolated revision", () => {
  it("is ok when the provider's configuration matches the policy", async () => {
    expect((await run(discoveryCheck, {})).status).toBe("ok");
  });

  it("names the mismatched fields", async () => {
    const result = await run(discoveryCheck, {
      discovery: { status: "failing", code: "mismatch", mismatched: ["issuer", "jwks_uri"] },
    });
    expect(result.status).toBe("failing");
    expect(result.reason?.en).toContain("issuer, jwks_uri");
  });

  it.each([
    ["network", "Could not reach"],
    ["rate_limited", "too often"],
    ["unexpected_response", "not readable"],
    ["not_applicable", "not readable"],
  ] as const)("maps %s to unknown", async (code, text) => {
    const result = await run(discoveryCheck, {
      discovery: { status: "unknown", code, mismatched: [] },
    });
    expect(result.status).toBe("unknown");
    expect(result.reason?.en).toContain(text);
  });
});
