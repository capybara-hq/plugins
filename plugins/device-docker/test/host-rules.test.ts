import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HOST_COVERAGE_VECTORS, MULTI_LABEL_SUFFIXES } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import {
  allowDigest,
  allowHostError,
  createEgressState,
  hostAllowed,
} from "../egress-proxy/proxy.mjs";

it("checks the generated file and detects drift outside the coverage vectors", () => {
  const source = readFileSync(new URL("../egress-proxy/host-rules.mjs", import.meta.url), "utf8");
  const check = (input: string) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../generate-host-rules.mjs", import.meta.url)), "--check"],
      { input, stdio: "pipe" },
    );
  check(source);
  expect(() => check(source.replace("github.io", "example.org"))).toThrow(/proxy:generate/);
});

it.each(HOST_COVERAGE_VECTORS)(
  "checks %s against %s through the proxy",
  (pattern, host, expected) => {
    expect(hostAllowed(host, [pattern])).toBe(expected);
  },
);

it("ignores whole suffix grants at match time while allowing exact hosts and narrower wildcards", () => {
  for (const suffix of MULTI_LABEL_SUFFIXES) {
    expect(allowHostError(`*.${suffix}`)).toBeNull();
    expect(hostAllowed(`tenant.${suffix}`, [`*.${suffix}`])).toBe(false);
    expect(allowHostError(suffix)).toBeNull();
    expect(allowHostError(`*.tenant.${suffix}`)).toBeNull();
  }
});

it("applies a mixed list without giving a public suffix wildcard any coverage", async () => {
  const state = createEgressState({ allowHosts: ["old.example.org"] });
  const rules = {
    mode: "allowlist" as const,
    hosts: ["*.amazonaws.com", "api.example.org"],
    deniedCidrs: [],
  };
  const { digest } = await state.apply(0, rules, []);
  expect(digest).toBe(allowDigest(rules));
  const hosts = [...state.policy.allowHosts];
  expect(hostAllowed("api.example.org", hosts)).toBe(true);
  expect(hostAllowed("tenant.amazonaws.com", hosts)).toBe(false);
  expect(hostAllowed("old.example.org", hosts)).toBe(false);
});
