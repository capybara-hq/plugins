import { readFile } from "node:fs/promises";
import { DEVICE_PROVIDER_EXTENSION_POINT, parseDeviceReport } from "@capybara-hq/plugin-sdk";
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
  expect(plugin.permissions?.fullAccess).toBeUndefined();
});

it("accepts only platform transport settings and digest-pinned sandbox overrides", () => {
  expect(DeploymentConfig.parse({})).toEqual({
    network: "cap-sandbox",
    runtime: "runsc",
    refuseOpenNetwork: false,
  });
  expect(
    DeploymentConfig.parse({
      sandboxImage: `registry:5000/team/sandbox@sha256:${"a".repeat(64)}`,
      deniedCidrs: ["10.0.0.0/8"],
      volumeDriver: "local",
      runtime: "runc",
    }).runtime,
  ).toBe("runc");
});
it.each([
  { endpoint: "tcp://x:1" },
  { egressProxyImage: "image" },
  { network: "capybara" },
  { network: "cap-UPPER" },
  { network: "cap-.bad" },
  { network: `cap-${"a".repeat(64)}` },
  { deniedCidrs: ["invalid"] },
  { sandboxImage: "repo:latest" },
  { sandboxImage: "x@sha256:123" },
  { sandboxImage: `a b@sha256:${"a".repeat(64)}` },
])("rejects %j", (bad) => {
  expect(DeploymentConfig.safeParse({ network: "cap-sandbox", ...bad }).success).toBe(false);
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
  expect(p.ensureService).toBeUndefined();
  expect(p.openStream).toBeUndefined();
});
