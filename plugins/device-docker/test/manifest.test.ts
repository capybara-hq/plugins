import { readFile } from "node:fs/promises";
import {
  configJsonSchema,
  DEVICE_PROVIDER_EXTENSION_POINT,
  parseDeviceReport,
} from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import plugin, { createDockerSandbox, DeploymentConfig } from "../src/index.js";
import { agentTreeDigest, CONTRACT } from "./agent-contract.js";

it("ships the digest of the exact supervisor tree in the revision", async () => {
  const readJson = async (name: string) =>
    JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), "utf8"));
  expect((await readJson("package.json")).files).toContain("images.json");
  expect(await readJson("images.json")).toMatchObject({
    contract: CONTRACT,
    agentDigest: await agentTreeDigest(),
  });
});

it("provides only device-provider@2 without raw access", () => {
  expect(plugin.provides).toEqual([DEVICE_PROVIDER_EXTENSION_POINT]);
  expect(plugin.permissions).toEqual({});
});

it("exports only declarative bounds to isolated admission, leaving transport checks to the kernel", () => {
  const schema = configJsonSchema(plugin.config?.deployment as never) as {
    additionalProperties: boolean;
    properties: Record<string, Record<string, unknown>>;
  };
  expect(schema.additionalProperties).toBe(false);
  expect(Object.keys(schema.properties).sort()).toEqual([
    "deniedCidrs",
    "network",
    "refuseOpenNetwork",
    "runtime",
    "sandboxImage",
    "volumeDriver",
  ]);
  const { network, runtime, sandboxImage, deniedCidrs, refuseOpenNetwork } = schema.properties;
  expect(runtime).toMatchObject({ type: "string", enum: ["runc", "runsc"], default: "runsc" });
  expect(network).toMatchObject({
    type: "string",
    minLength: 5,
    maxLength: 67,
    default: "cap-sandbox",
  });
  expect(sandboxImage).toMatchObject({ type: "string", minLength: 73 });
  expect(sandboxImage).not.toHaveProperty("maxLength");
  expect(deniedCidrs).toMatchObject({ type: "array", items: { type: "string" }, maxItems: 64 });
  expect(schema.properties.volumeDriver).toMatchObject({
    type: "string",
    minLength: 1,
    maxLength: 128,
  });
  expect(deniedCidrs?.items).toEqual({ type: "string" });
  expect(refuseOpenNetwork).toMatchObject({ type: "boolean", default: false });
});
it("matches the transport declarations and refuses every work method locally", async () => {
  const p = createDockerSandbox();
  expect(p.declarations).toEqual({
    owner: false,
    outsideSandbox: false,
    privateHosts: false,
    hostServices: false,
    egressAllowlist: true,
  });
  const signal = new AbortController().signal;
  const ref = { handle: null } as Parameters<typeof p.report>[0];
  expect(parseDeviceReport(await p.report(ref, signal))).toMatchObject({
    home: null,
    limits: [],
    reset: true,
  });
  expect(
    await p.lowerCeiling?.(ref, { epoch: "test", revision: 2, hostServices: false }, signal),
  ).toEqual({ epoch: "test", revision: 2, outsideSandbox: false, hostServices: false });
  for (const [key, fn] of Object.entries(p)) {
    if (["report", "lowerCeiling", "declarations"].includes(key)) continue;
    await expect(fn()).rejects.toThrow("kernel");
  }
  expect(p).not.toHaveProperty("stopHostService");
});

it.each(["serviceStatus", "ensureService", "stopService", "serviceRequest", "openStream"] as const)(
  "advertises %s only for kernel dispatch",
  (method) => {
    expect(createDockerSandbox()[method]).toBeTypeOf("function");
  },
);

it("matches the kernel's 64 CIDR limit and treats local like the omitted driver in process", () => {
  const deniedCidrs = Array(64).fill("192.0.2.0/24");
  expect(
    DeploymentConfig.parse({ volumeDriver: "local", deniedCidrs }).volumeDriver,
  ).toBeUndefined();
  expect(DeploymentConfig.parse({ deniedCidrs }).volumeDriver).toBeUndefined();
  expect(DeploymentConfig.safeParse({ deniedCidrs: [...deniedCidrs, "::1/128"] }).success).toBe(
    false,
  );
  expect(DeploymentConfig.parse({ volumeDriver: "quota-driver" }).volumeDriver).toBe(
    "quota-driver",
  );
});
