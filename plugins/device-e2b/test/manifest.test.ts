import { readFileSync } from "node:fs";
import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import {
  assertExtensionSecretsReachable,
  extensionDeploymentSecretValues,
} from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import plugin, { DeploymentConfig } from "../src/index.js";

const config = {
  apiKey: "e2b_canary",
  apiUrl: "https://api.e2b.invalid",
  domain: "e2b.invalid",
  template: "cap-v2",
  timeoutSeconds: 3600,
  domainAllowlist: true,
};
it("registers only the reviewed transport without accessing secrets, network or storage", async () => {
  const provide = vi.fn();
  await plugin.setup(
    new Proxy(
      { provide },
      {
        get(target, key) {
          if (key === "config") return {};
          if (key !== "provide") throw Error("Unexpected capability");
          return target.provide;
        },
      },
    ) as never,
  );
  expect(provide.mock.calls).toEqual([
    [
      DEVICE_PROVIDER_EXTENSION_POINT,
      {
        transport: "e2b",
        declarations: {
          owner: false,
          outsideSandbox: false,
          privateHosts: false,
          egressAllowlist: true,
          hostServices: false,
        },
      },
    ],
  ]);
  expect(plugin.permissions).toEqual({
    net: { privateEndpoints: [expect.objectContaining({ alias: "e2b" })] },
  });
  expect(plugin.migrations).toBe("../migrations");
  assertExtensionSecretsReachable(plugin);
  expect(extensionDeploymentSecretValues(plugin, config)).toEqual([config.apiKey]);
});
it("ships the connection guides", () => {
  const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  expect(JSON.parse(read(".capybara-plugin/plugin.json")).setupGuides).toEqual([
    { id: "connect", place: "device-connection" },
  ]);
  for (const file of ["connect.md", "connect.zh.md"]) expect(read("guides/" + file)).toMatch(/^# /);
});
it("requires explicit routing, accepts only the six reviewed fields and bounds the timeout", () => {
  expect(DeploymentConfig.parse(config)).toEqual(config);
  for (const field of Object.keys(config))
    expect
      .soft(DeploymentConfig.safeParse({ ...config, [field]: undefined }).success, field)
      .toBe(false);
  for (const override of [
    { domain: "UPPER.example" },
    { domain: "local" },
    { template: "Bad template" },
    { timeoutSeconds: 59 },
    { timeoutSeconds: 86401 },
    { apiKey: "" },
    { domainAllowlist: "true" },
    { envdUrl: "https://other.invalid" },
  ])
    expect.soft(DeploymentConfig.safeParse({ ...config, ...override }).success).toBe(false);
});
it.each([
  "invalid",
  "http://api.example",
  "https://u@api.example",
  "https://api.example/path",
  "https://api.example?arg",
  "https://api.example#frag",
])("refuses a non-HTTPS origin or extra URL components (%s)", (apiUrl) => {
  expect(DeploymentConfig.safeParse({ ...config, apiUrl }).success).toBe(false);
});
