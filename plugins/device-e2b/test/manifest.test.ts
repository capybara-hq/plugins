const db = (): never => {
  throw new Error("A report must not read command history.");
};

import { readFileSync } from "node:fs";
import {
  configJsonSchema,
  DEVICE_PROVIDER_EXTENSION_POINT,
  parseDeviceReport,
} from "@capybara-hq/plugin-sdk";
import {
  assertExtensionSecretsReachable,
  extensionDeploymentSecretValues,
} from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import plugin, {
  createE2BSandbox,
  DeploymentConfig,
  decodeOutput,
  exitCodeOf,
  providerConfig,
  publishedImage,
  templateAlias,
} from "../src/index.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Parameters<
  typeof createE2BSandbox
>[1]["log"];

describe("decodeOutput", () => {
  const zh = Buffer.from("a中", "utf8"); // 61 e4 b8 ad
  it("drops an incomplete trailing character only when truncated", () => {
    expect(decodeOutput(zh.subarray(0, 3), true)).toBe("a");
    expect(decodeOutput(zh.subarray(0, 2), true)).toBe("a");
    expect(decodeOutput(zh, true)).toBe("a中");
    expect(decodeOutput(Buffer.from("abc"), true)).toBe("abc");
    expect(decodeOutput(zh.subarray(0, 3), false)).toBe("a�");
  });
});

describe("exitCodeOf", () => {
  it("maps envd end events", () => {
    expect(exitCodeOf({ exited: true, exitCode: 3, status: "exit status 3" })).toBe(3);
    expect(exitCodeOf({ exited: true, status: "exit status 0" })).toBe(0);
    expect(exitCodeOf({ exitCode: -1, status: "signal: killed" })).toBe(137);
    expect(exitCodeOf({ exitCode: -1, status: "signal: segmentation fault (core dumped)" })).toBe(
      139,
    );
    expect(exitCodeOf({ exitCode: -1, status: "signal: terminated" })).toBe(143);
    expect(exitCodeOf({ exitCode: -1, status: "signal: something new" })).toBeNull();
    expect(exitCodeOf({})).toBeNull();
  });
});

/** The manifest and the deployment config. */
describe("device-e2b manifest", () => {
  it("provides device-provider@2 and declares only the e2b private endpoint alias", () => {
    expect(plugin.name).toBe("device-e2b");
    expect(DEVICE_PROVIDER_EXTENSION_POINT).toBe("device-provider@2");
    expect(plugin.provides).toEqual([DEVICE_PROVIDER_EXTENSION_POINT]);
    expect(plugin.permissions).toEqual({
      net: { privateEndpoints: [expect.objectContaining({ alias: "e2b" })] },
    });
    expect(plugin.migrations).toBe("../migrations");
    expect(plugin.sdk).toBe("^0.1.0-rc.130");
  });

  it("declares its capabilities (also without domainAllowlist) and ships the device-connection guide", () => {
    for (const domainAllowlist of [true, false]) {
      const sbx = createE2BSandbox(
        providerConfig(DeploymentConfig.parse({ apiKey: "k", domainAllowlist })),
        { db, fetch, log: silent },
      );
      expect(sbx.declarations).toEqual({
        owner: false,
        outsideSandbox: false,
        privateHosts: false,
        egressAllowlist: true,
        hostServices: false,
      });
    }
    const manifest = JSON.parse(
      readFileSync(new URL("../.capybara-plugin/plugin.json", import.meta.url), "utf8"),
    ) as { name: string; setupGuides?: unknown };
    expect(manifest.name).toBe("device-e2b");
    expect(manifest.setupGuides).toEqual([{ id: "connect", place: "device-connection" }]);
    for (const file of ["connect.md", "connect.zh.md"]) {
      const text = readFileSync(new URL(`../guides/${file}`, import.meta.url), "utf8");
      expect(text.startsWith("# ")).toBe(true);
    }
  });

  it("report describes the microVM, names the metadata residual and offers reset", async () => {
    const sig = AbortSignal.timeout(5000);
    const sbx = createE2BSandbox(providerConfig(DeploymentConfig.parse({ apiKey: "k" })), {
      db,
      fetch,
      log: silent,
    });
    const alias = templateAlias(publishedImage(plugin.version));
    const none = await sbx.report({ deviceId: "d1", orgId: "o1", handle: null }, sig);
    expect(none).toMatchObject({ reset: true, home: null, limits: [] });
    expect(none.revision).toBe(`${plugin.version}:${alias}:none`);
    expect(none.description.en).toMatch(/E2B sandbox \(microVM\).*metadata service/);
    expect(none.description.zh).toMatch(/元数据端点/);
    expect("changeHint" in none).toBe(false);
    expect(parseDeviceReport(none)).toEqual(none);
    const own = createE2BSandbox(
      providerConfig(DeploymentConfig.parse({ apiKey: "k", template: "my-template" })),
      { db, fetch, log: silent },
    );
    const withHandle = await own.report(
      { deviceId: "d1", orgId: "o1", handle: { id: "sbx1" } },
      sig,
    );
    expect(withHandle.revision).toBe(`${plugin.version}:my-template:sbx1`);
  });

  it("the default template comes from the image published with this plugin's version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(plugin.version).toBe(pkg.version);
    const c = providerConfig(DeploymentConfig.parse({ apiKey: "k" }));
    expect(c.defaultImage).toBe(`ghcr.io/capybara-hq/capybara-sandbox:${plugin.version}`);
    expect(publishedImage("0.1.0-rc.3")).toBe("ghcr.io/capybara-hq/capybara-sandbox:0.1.0-rc.3");
    expect(templateAlias(publishedImage("0.1.0-rc.3"))).toBe("capybara-sandbox-0-1-0-rc-3");
    expect(templateAlias("registry:5000/x/img:V1_2")).toBe("capybara-sandbox-v1-2");
    expect(templateAlias("img")).toBe("capybara-sandbox-latest");
  });

  it("deployment config: defaults and validation", () => {
    expect(DeploymentConfig.parse({ apiKey: "e2b_x" })).toEqual({
      apiKey: "e2b_x",
      domain: "e2b.app",
      timeoutSeconds: 3600,
      domainAllowlist: true,
    });
    const c = DeploymentConfig.parse({ apiKey: "e2b_x", template: "capybara-sandbox" });
    expect(c).toEqual({
      apiKey: "e2b_x",
      template: "capybara-sandbox",
      domain: "e2b.app",
      timeoutSeconds: 3600,
      domainAllowlist: true,
    });
    expect(
      DeploymentConfig.parse({
        apiKey: "k",
        template: "t",
        apiUrl: "https://e2b-api.internal.example.com",
        domain: "sbx.example.com",
      }),
    ).toMatchObject({ apiUrl: "https://e2b-api.internal.example.com", domain: "sbx.example.com" });
    expect(() => DeploymentConfig.parse({ template: "t" })).toThrow();
    expect(() => DeploymentConfig.parse({ apiKey: "k", template: "" })).toThrow();
    expect(() =>
      DeploymentConfig.parse({ apiKey: "k", template: "t", apiUrl: "ftp://x" }),
    ).toThrow();
    expect(() =>
      DeploymentConfig.parse({ apiKey: "k", template: "t", domain: "https://e2b.app" }),
    ).toThrow();
    expect(() =>
      DeploymentConfig.parse({ apiKey: "k", template: "t", timeoutSeconds: 10 }),
    ).toThrow();
    expect(() =>
      DeploymentConfig.parse({ apiKey: "k", template: "t", timeoutSeconds: 90_000 }),
    ).toThrow();
  });

  it("deployment config stays inside the isolated tier's schema subset (no pattern)", () => {
    const schema = JSON.stringify(configJsonSchema(plugin.config?.deployment as never));
    expect(schema).not.toContain('"pattern"');
    expect(DeploymentConfig.safeParse({ apiKey: "k", domain: "E2B.app" }).success).toBe(false);
    expect(DeploymentConfig.safeParse({ apiKey: "k", domain: "e2b" }).success).toBe(false);
    expect(DeploymentConfig.parse({ apiKey: "k", domain: "sbx.example.com" }).domain).toBe(
      "sbx.example.com",
    );
  });

  it("the removed openEgress / allowOpenEgress point at the network policy", () => {
    for (const key of ["openEgress", "allowOpenEgress"]) {
      const r = DeploymentConfig.safeParse({ apiKey: "k", [key]: "proxy" });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message).join("\n")).toMatch(
        /the org cloud network decides/,
      );
    }
    // any other unknown key keeps the plain message
    const other = DeploymentConfig.safeParse({ apiKey: "k", nope: 1 });
    expect(other.error?.issues[0]?.message).toMatch(/Unrecognized key/);
  });

  it("apiKey is a secret the kernel can reach and redact", () => {
    assertExtensionSecretsReachable(plugin);
    expect(
      extensionDeploymentSecretValues(plugin, { apiKey: "e2b_secret_value", template: "t" }),
    ).toEqual(["e2b_secret_value"]);
  });

  it("test-only options cannot be set from plugin config", () => {
    expect(() =>
      DeploymentConfig.parse({ apiKey: "k", template: "t", envdUrl: "http://127.0.0.1:1" }),
    ).toThrow();
  });
});
