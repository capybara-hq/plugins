import { parseDeviceReport } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  type Binding,
  type Connection,
  describeLocalDevice,
  deviceReportOf,
  reportMoved,
  supportOf,
} from "../src/index.js";
import { consentOf, ROOTS, SUPPORT } from "./fakes.js";

const connection = (consent = consentOf()): Connection => ({
  deviceId: "dev-1",
  orgId: "org-1",
  machineId: "machine-1",
  connectionId: "connection-1",
  machineEpoch: 1,
  roots: ROOTS,
  home: "/home/me",
  sessionIsolation: false,
  features: ["projects"],
  permissionSupport: SUPPORT,
  consent,
  instanceGeneration: null,
  runtimeIdentity: null,
});

const HASH = (c: string) => c.repeat(64);
const OUTSIDE = { ...SUPPORT, outsideSandbox: true };
const bindingWith = (permissionSupport: typeof SUPPORT): Binding => ({
  deviceId: "dev-1",
  instanceId: "dev-1",
  generation: "1",
  bindingId: "b-1",
  previousGeneration: null,
  status: "installed",
  installed: {
    runtimeIdentity: {
      runtimeHash: HASH("a"),
      helperHash: HASH("b"),
      imageFingerprint: HASH("c"),
      instanceGeneration: "1",
    },
    permissionSupport,
  },
});
const handle = { id: "dev-1", generation: "1" };

describe("the device report", () => {
  it("is a valid report with no change hint: only the owner changes the consent, on the computer", () => {
    const report = parseDeviceReport(deviceReportOf(connection(), null));
    expect(report.changeHint).toBeUndefined();
    expect(report.home).toBe("/home/me");
    expect(deviceReportOf(null, null).changeHint).toBeUndefined();
  });

  it("describes the rules and each consent answer in en and zh", () => {
    const texts = (["on", "off", "never"] as const).flatMap((outsideSandbox) =>
      (["on", "off", "never"] as const).map((hostServices) =>
        describeLocalDevice(consentOf({ outsideSandbox, hostServices })),
      ),
    );
    expect(new Set(texts.map((t) => t.en)).size).toBe(9);
    expect(new Set(texts.map((t) => t.zh)).size).toBe(9);
    for (const t of texts) {
      // every combination is a valid report description (at most 300 characters)
      expect(
        parseDeviceReport({ revision: "r", description: t, home: null, limits: [], reset: false })
          .description,
      ).toEqual(t);
      expect(t.en).toMatch(/^Reads the computer except secrets and other connections; /);
      expect(t.en).toContain("private addresses need approval");
      expect(t.zh).toMatch(/^读取整台电脑（密钥和其他连接除外）；/);
      // never classified as local or cloud; zh says 智能体 and never 企业
      expect(t.en).not.toMatch(/\blocal\b|cloud|\bagent/i);
      expect(t.zh).not.toMatch(/本机|云|企业|agent/i);
    }
    expect(describeLocalDevice(consentOf({ outsideSandbox: "never" })).en).toContain(
      "the owner keeps every call in the sandbox",
    );
    expect(describeLocalDevice(consentOf({ hostServices: "never" })).zh).toContain(
      "电脑主人不允许平台信任的插件运行程序",
    );
    // the report's description carries the same line
    const consent = consentOf({ hostServices: "on" });
    expect(deviceReportOf(connection(consent), null).description).toEqual(
      describeLocalDevice(consent),
    );
  });

  it("lists the consent under limits, with the count of approved host services", () => {
    const none = deviceReportOf(connection(), null);
    expect(none.limits).toEqual([
      {
        label: { en: "Outside the sandbox", zh: "沙箱外运行" },
        value: { en: "per approved call", zh: "仅限获批的单次调用" },
      },
      {
        label: { en: "Host services", zh: "主机服务" },
        value: { en: "asks on the computer first", zh: "先在电脑上询问" },
      },
    ]);
    const two = deviceReportOf(
      connection(
        consentOf({
          hostServices: "on",
          services: [
            { id: "agents.claude", digest: `sha256:${HASH("1")}` },
            { id: "agents.codex", digest: `sha256:${HASH("2")}` },
          ],
        }),
      ),
      null,
    );
    expect(two.limits.at(-1)).toEqual({
      label: { en: "Approved host services", zh: "已批准的主机服务" },
      value: { en: "2" },
    });
  });

  it("the revision moves with every consent change, not with the order of approved services", () => {
    const a = { id: "agents.claude", digest: `sha256:${HASH("1")}` };
    const b = { id: "agents.codex", digest: `sha256:${HASH("2")}` };
    const base = connection(consentOf({ services: [a, b] }));
    const rev = (c: Connection) => deviceReportOf(c, null).revision;
    expect(rev(connection(consentOf({ services: [b, a] })))).toBe(rev(base));
    for (const changed of [
      consentOf({ services: [a, b], revision: 2 }),
      consentOf({ services: [a, b], outsideSandbox: "never" }),
      consentOf({ services: [a, b], hostServices: "on" }),
      consentOf({ services: [a] }),
    ]) {
      const next = connection(changed);
      expect(rev(next)).not.toBe(rev(base));
      expect(
        reportMoved({ connection: base, binding: null }, { connection: next, binding: null }),
      ).toBe(true);
    }
    expect(
      reportMoved({ connection: base, binding: null }, { connection: { ...base }, binding: null }),
    ).toBe(false);
  });
});

describe("permission support", () => {
  it("runs outside the sandbox while the consent is on or off, never with never", () => {
    const binding = bindingWith(OUTSIDE);
    for (const outsideSandbox of ["on", "off"] as const)
      expect(
        supportOf(handle, connection(consentOf({ outsideSandbox })), binding).outsideSandbox,
      ).toBe(true);
    const never = supportOf(handle, connection(consentOf({ outsideSandbox: "never" })), binding);
    expect(never.outsideSandbox).toBe(false);
    expect(never).not.toHaveProperty("limitedBy");
    // a machine that cannot run outside the sandbox stays in it whatever its owner said
    expect(supportOf(handle, connection(), bindingWith(SUPPORT)).outsideSandbox).toBe(false);
  });

  it("keeps the open internet the machine attested and drops a loopback claim", () => {
    const claims = bindingWith({
      ...OUTSIDE,
      network: { ...OUTSIDE.network, loopbackPorts: true },
    });
    expect(supportOf(handle, connection(), claims).network).toEqual(SUPPORT.network);
  });
});
