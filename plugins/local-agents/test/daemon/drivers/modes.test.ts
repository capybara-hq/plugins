import { realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { localAgentSpecs } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { ClaudeDriver } from "../../../daemon/drivers/claude.js";
import { driverMode } from "../../../daemon/drivers/modes.js";
import * as processes from "../../../daemon/drivers/process.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import * as versions from "../../../daemon/drivers/version.js";
import { AGENT_KINDS } from "../../../daemon/protocol.js";
import { fakeMachine, Recorder, testLaunch } from "./helpers.js";

it("accounts for every SDK kind except the explicit pending descriptors", () => {
  const pending: string[] = [];
  expect(pending).toEqual([]);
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
it.each(AGENT_KINDS)("blocks unverified agent launches and warns people for %s", async (kind) => {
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
            rec.events.some((e) => e.type === "notice" && e.code === "version_unverified"),
          ).toBe(true);
        }
      } finally {
        await driver.stop();
      }
    }
  } finally {
    m.remove();
  }
});

it.each([
  ["claude", "2.1.325", "2.1.324"],
  ["codex", "0.171.0-alpha.13.2", "0.170.0"],
] as const)(
  "rechecks the %s version at each scan and launch using the detected limit",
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
      expect(calls.mock.calls.filter(([, args]) => args[0] === "--version")).toHaveLength(4);
    } finally {
      vi.restoreAllMocks();
      m.remove();
    }
  },
);

it.each(AGENT_KINDS)("reports a changed %s executable once without restarting", async (kind) => {
  const m = fakeMachine([kind]);
  const rec = new Recorder();
  const driver = new RealRegistry({ env: m.env, home: m.dir }).create(kind, rec.sink);
  try {
    await driver.start({
      initiator: "person",
      cwd: m.dir,
      conversationId: "c",
      messageId: "m",
      text: "one",
      launch: { ...testLaunch, async persist() {} },
    });
    await rec.turn(1);
    const count = m.starts().length;
    const file = join(m.dir, kind);
    unlinkSync(file);
    symlinkSync(process.execPath, file);
    for (const n of [2, 3]) {
      await driver.send("again", false);
      expect((await rec.turn(n)).state).toBe("ended");
    }
    expect(m.starts()).toHaveLength(count);
    expect(
      rec.events.filter((e) => e.type === "notice" && e.code === "binary_changed"),
    ).toHaveLength(1);
  } finally {
    await driver.stop();
    m.remove();
  }
});

it("checks an unknown version again on resume, warns a person and refuses delegated starts", async () => {
  const m = fakeMachine(["claude"]);
  const env = { env: m.env, home: m.dir };
  const opts = {
    cwd: m.dir,
    conversationId: "c",
    messageId: "m",
    text: "hello",
    launch: testLaunch,
  };
  const rec = new Recorder();
  const first = new ClaudeDriver(env, rec.sink);
  const resumed = new ClaudeDriver(env, rec.sink);
  const delegated = new ClaudeDriver(env, rec.sink);
  try {
    await first.start({ ...opts, initiator: "person" });
    await rec.turn(1);
    const session = rec.events.find((e) => e.type === "session");
    if (!session) throw Error("missing session");
    await first.stop();
    m.env.FAKE_VERSION = "unknown";
    expect(await resumed.resume(session.sessionId, { ...opts, initiator: "person" })).toBe(true);
    await resumed.send("new", false);
    expect((await rec.turn(2)).state).toBe("ended");
    expect(rec.events).toContainEqual(
      expect.objectContaining({ type: "notice", code: "version_unknown" }),
    );
    await expect(delegated.start({ ...opts, initiator: "agent" })).rejects.toThrow(
      /did not report/,
    );
  } finally {
    await Promise.all([first.stop(), resumed.stop(), delegated.stop()]);
    m.remove();
  }
});

it.each(AGENT_KINDS)(
  "refuses a %s executable swapped between the probe and spawn",
  async (kind) => {
    const m = fakeMachine([kind]);
    const rec = new Recorder();
    const driver = new RealRegistry({ env: m.env, home: m.dir }).create(kind, rec.sink);
    try {
      await expect(
        driver.start({
          initiator: "person",
          cwd: m.dir,
          conversationId: "c",
          messageId: "m",
          text: "hello",
          launch: {
            ...testLaunch,
            claim() {
              const file = join(m.dir, kind);
              unlinkSync(file);
              symlinkSync(join(m.dir, "missing"), file);
            },
            async persist() {},
          },
        }),
      ).rejects.toMatchObject({ failureCode: "identity_mismatch" });
    } finally {
      await driver.stop();
      m.remove();
    }
  },
);

it.each(["claude", "codex"] as const)(
  "spawns the checked %s realpath even if the PATH link moves after the final check",
  async (kind) => {
    const m = fakeMachine([kind]);
    const rec = new Recorder();
    const driver = new RealRegistry({ env: m.env, home: m.dir }).create(kind, rec.sink);
    const spawn = processes.spawnAgent;
    const link = join(m.dir, kind);
    const checked = realpathSync(link);
    const spy = vi.spyOn(processes, "spawnAgent").mockImplementation((file, ...args) => {
      unlinkSync(link);
      symlinkSync(join(m.dir, "missing"), link);
      expect(file).toBe(checked);
      return spawn(file, ...args);
    });
    try {
      await driver.start({
        initiator: "person",
        cwd: m.dir,
        conversationId: "c",
        messageId: "m",
        text: "hello",
        launch: testLaunch,
      });
      expect((await rec.turn(1)).state).toBe("ended");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await driver.stop();
      m.remove();
    }
  },
);
