import { localAgentSpecs } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { driverMode } from "../../../daemon/drivers/modes.js";
import * as processes from "../../../daemon/drivers/process.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import * as versions from "../../../daemon/drivers/version.js";
import { AGENT_KINDS } from "../../../daemon/protocol.js";
import { fakeMachine, Recorder, testLaunch } from "./helpers.js";

it("accounts for every SDK kind except the explicit pending descriptors", () => {
  const pending = ["copilot", "qwen", "kimi"];
  expect(
    localAgentSpecs()
      .map((s) => s.kind)
      .filter((k) => !AGENT_KINDS.some((x) => x === k))
      .sort(),
  ).toEqual(pending.sort());
  for (const kind of AGENT_KINDS) {
    const spec = localAgentSpecs().find((s) => s.kind === kind);
    expect(spec).toBeDefined();
    for (const mode of spec?.modes ?? []) expect(driverMode(kind, mode.id)).toEqual(mode);
    expect(() => driverMode(kind, "invalid")).toThrow();
  }
  const registry = new RealRegistry({ env: {} });
  // @ts-expect-error Malformed request at runtime.
  expect(() => registry.create("foreign", () => {})).toThrow();
});
it.each(["claude", "codex", "agy"] as const)(
  "blocks unverified agent launches and warns people for %s",
  async (kind) => {
    const m = fakeMachine([kind]);
    const registry = new RealRegistry({ env: m.env, home: m.dir });
    try {
      for (const initiator of ["agent", "person"] as const) {
        const rec = new Recorder();
        const driver = registry.create(kind, rec.sink);
        try {
          if (initiator === "agent") {
            const resumed = registry.create(kind, rec.sink);
            try {
              await expect(
                resumed.resume("known", {
                  initiator,
                  cwd: m.dir,
                  storedCwd: m.dir,
                  conversationId: "c",
                  launch: testLaunch,
                }),
              ).rejects.toThrow(/not been tested/);
            } finally {
              await resumed.stop();
            }
          }
          const start = driver.start({
            initiator,
            cwd: m.dir,
            conversationId: "c",
            messageId: "m",
            text: "hello",
            launch: { ...testLaunch, async persist() {} },
          });
          if (initiator === "agent") {
            await expect(start).rejects.toThrow(/not been tested/);
            expect(m.starts()).toEqual([]);
          } else {
            await start;
            expect((await rec.turn(1)).state).toBe("ended");
            expect(
              rec.events.some((e) => e.type === "activity" && e.title.includes("not been tested")),
            ).toBe(true);
          }
        } finally {
          await driver.stop();
        }
      }
    } finally {
      m.remove();
    }
  },
);

it.each([
  ["claude", "2.1.325", "2.1.324"],
  ["codex", "0.171.0-alpha.13.2", "0.170.0"],
] as const)(
  "shares the detected %s version and tested limit with launch",
  async (kind, installed, older) => {
    const m = fakeMachine([kind]);
    const registry = new RealRegistry({ env: m.env, home: m.dir });
    const calls = vi.spyOn(processes, "runCommand");
    try {
      const limit = vi.spyOn(versions, "dedicatedTestedUpTo");
      for (const tested of [installed, older]) {
        limit.mockReturnValue(tested);
        const d = (await registry.detect()).find((a) => a.kind === kind);
        expect(d).toMatchObject({ version: installed, testedUpTo: tested });
        const rec = new Recorder();
        const driver = registry.create(kind, rec.sink);
        try {
          const start = driver.start({
            initiator: "agent",
            cwd: m.dir,
            conversationId: "c",
            messageId: "m",
            text: "hello",
            launch: testLaunch,
          });
          if (tested === installed) {
            await start;
            expect((await rec.turn(1)).state).toBe("ended");
          } else await expect(start).rejects.toThrow(/newer/);
        } finally {
          await driver.stop();
        }
      }
      expect(calls.mock.calls.filter(([, args]) => args[0] === "--version")).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      m.remove();
    }
  },
);
