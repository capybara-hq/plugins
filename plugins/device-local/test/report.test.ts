import { parseDeviceReport } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { type Connection, deviceReportOf, reportFor, reportMoved } from "../src/index.js";
import { consentOf, memoryStore, ROOTS } from "./fakes.js";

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
  consent,
});

describe("device report", () => {
  it("reports both boolean maxima in English and Chinese within the SDK limits", () => {
    for (const hostServices of [true, false])
      for (const outsideSandbox of [true, false]) {
        const consent = consentOf({ hostServices, outsideSandbox });
        const report = parseDeviceReport(deviceReportOf(connection(consent), null));
        expect(report.home).toBe("/home/me");
        expect(report.description.en).toContain("private addresses need approval");
        expect(report.description.zh).toContain("访问内网地址需批准");
        expect(report.description.en).toContain(
          outsideSandbox ? "per approved call" : "keeps every call in the sandbox",
        );
        expect(report.limits[1]?.value.en).toBe(hostServices ? "on" : "off");
      }
  });
  it("hides another organization's report and changes revision on consent or generation changes", async () => {
    const { store, connections } = memoryStore();
    const c = connection();
    connections.set(c.deviceId, c);
    expect((await reportFor(store, { deviceId: c.deviceId, orgId: "other" })).home).toBeNull();
    const before = { connection: c, binding: null };
    expect(
      reportMoved(before, { connection: connection(consentOf({ revision: 2 })), binding: null }),
    ).toBe(true);
    expect(
      reportMoved(before, {
        connection: c,
        binding: { deviceId: c.deviceId, generation: "1", status: "active" },
      }),
    ).toBe(true);
  });
});
