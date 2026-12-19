import { PRIVATE_ENDPOINT_ALIAS_RE } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import plugin from "../src/index.js";

/**
 * The deployment config requires the API key, so a deployment without one is "needs config" in
 * the kernel (and each org following the platform needs configuration) instead of a loaded
 * provider that fails to list.
 */
const schema = plugin.config?.deployment as z.ZodObject;

describe("deployment config", () => {
  it("is invalid without an API key", () => {
    for (const config of [{}, { apiKey: "" }, { region: "cn-beijing" }]) {
      const r = schema.safeParse(config);
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.path.join("."))).toContain("apiKey");
    }
  });

  it("is valid with an API key, the other fields defaulted", () => {
    const r = schema.safeParse({ apiKey: "sk-test" });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ apiKey: "sk-test", region: "cn-beijing" });
  });
});

describe("private endpoint aliases", () => {
  it("declares only the data-plane alias with a bilingual purpose", () => {
    const endpoints = plugin.permissions?.net?.privateEndpoints ?? [];
    expect(endpoints.map((e) => e.alias)).toEqual(["llm-gateway"]);
    for (const entry of endpoints) {
      expect(entry.alias).toMatch(PRIVATE_ENDPOINT_ALIAS_RE);
      expect(entry.purpose?.zh?.trim().length).toBeGreaterThan(0);
      expect(entry.purpose?.en?.trim().length).toBeGreaterThan(0);
    }
  });
});

it("removes management credentials, checks and control-plane grants", () => {
  expect(Object.keys(schema.shape)).toEqual(["apiKey", "region"]);
  expect(plugin.permissions?.setupChecks).toBeUndefined();
  expect(JSON.stringify(plugin.permissions)).not.toContain("volcengineapi.com");
});
