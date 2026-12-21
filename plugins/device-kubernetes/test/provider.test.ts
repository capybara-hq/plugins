import { expect, it } from "vitest";
import { createKubernetesSandbox, DeploymentConfig } from "../src/index.js";

it("admits only the three deployment fields and full image pins", () => {
  const digest = "a".repeat(64);
  const config = {
    sandboxImage: `mirror:5000/team/device@sha256:${digest}`,
    deniedCidrs: ["10.0.0.0/8", "2001:db8::/32"],
    refuseOpenNetwork: true,
  };
  expect(DeploymentConfig.parse(config)).toEqual(config);
  expect(DeploymentConfig.parse({}).refuseOpenNetwork).toBe(false);
  for (const bad of [
    { runtime: "runsc" },
    { endpoint: "cluster" },
    { volumeDriver: "local" },
    { network: "cap-sandbox" },
    { deniedCidrs: ["::/129"] },
    { deniedCidrs: Array(65).fill("10.0.0.0/8") },
    { sandboxImage: "latest" },
    { sandboxImage: `device:tag@sha256:${digest}` },
  ]) {
    expect(DeploymentConfig.safeParse(bad).success).toBe(false);
  }
});

it("leaves device work to the broker and never offers services", async () => {
  const provider = createKubernetesSandbox();
  expect(provider.declarations).toEqual({
    owner: false,
    outsideSandbox: false,
    privateHosts: false,
    egressAllowlist: true,
    hostServices: false,
  });
  for (const key of [
    "serviceStatus",
    "ensureService",
    "stopService",
    "serviceRequest",
    "openStream",
  ])
    expect(provider).not.toHaveProperty(key);
  for (const [key, method] of Object.entries(provider)) {
    if (typeof method === "function" && !["report", "lowerCeiling"].includes(key))
      await expect(Reflect.apply(method, provider, [])).rejects.toThrow("kernel");
  }
});
