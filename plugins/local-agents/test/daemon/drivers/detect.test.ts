import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agyUsageReport } from "../../../daemon/drivers/agy.js";
import { RealRegistry } from "../../../daemon/drivers/registry.js";
import type { AgentDetection, AgentReply } from "../../../daemon/protocol.js";
import { admittedRequest, eventTypes, removeDir, startTestDaemon, turnEnded } from "../helpers.js";
import { alive, type FakeMachine, fakeMachine, until } from "./helpers.js";

let machine: FakeMachine | undefined;
afterEach(() => {
  machine?.remove();
  machine = undefined;
});

const registryOn = (m: FakeMachine) => new RealRegistry({ env: m.env, home: m.dir });
const byKind = (list: AgentDetection[], kind: string) => list.find((a) => a.kind === kind);

describe("detect", () => {
  it("reports each installed agent with its version, login, models, efforts and modes", async () => {
    machine = fakeMachine();
    const agents = await registryOn(machine).detect();
    expect(agents.map((a) => a.kind)).toEqual(["claude", "codex", "agy"]);
    expect(byKind(agents, "claude")).toMatchObject({
      installed: true,
      version: "2.1.325",
      minVersion: "2.1",
      outdated: false,
      loggedIn: true,
      models: [
        { id: "default", label: "Default (recommended)" },
        { id: "sonnet", label: "Sonnet" },
        { id: "claude-haiku-old", label: "Haiku (no effort)" },
      ],
      efforts: ["low", "medium", "high", "max"],
    });
    expect(byKind(agents, "claude")?.modes.map((m) => m.id)).toEqual([
      "manual",
      "acceptEdits",
      "auto",
      "plan",
      "bypassPermissions",
    ]);
    expect(byKind(agents, "claude")?.reason).toBeUndefined();
    expect(byKind(agents, "codex")).toMatchObject({
      installed: true,
      version: "0.171.0-alpha.13.2",
      outdated: false,
      loggedIn: true,
      models: [{ id: "gpt-fake", label: "GPT Fake" }],
      efforts: ["low", "high"],
    });
    expect(byKind(agents, "codex")?.modes.map((m) => m.id)).toEqual([
      "default",
      "untrusted",
      "read-only",
      "full-access",
    ]);
    expect(byKind(agents, "agy")).toMatchObject({
      installed: true,
      version: "1.5.20",
      outdated: false,
      loggedIn: true,
      models: [
        { id: "fake-model-high", label: "Fake Model (High)" },
        { id: "fake-model-low", label: "Fake Model (Low)" },
      ],
      efforts: [],
    });
    expect(byKind(agents, "agy")?.modes.map((m) => m.id)).toContain("yolo");
  });

  it("a binary missing from the login PATH is not installed", async () => {
    machine = fakeMachine(["codex"]);
    const agents = await registryOn(machine).detect();
    expect(byKind(agents, "claude")).toEqual({
      kind: "claude",
      installed: false,
      minVersion: "2.1",
      outdated: false,
      loggedIn: null,
      reason: "Claude Code is not installed on this computer: no `claude` on the login PATH.",
      models: [],
      efforts: [],
      modes: expect.any(Array),
    });
    expect(byKind(agents, "agy")?.installed).toBe(false);
    expect(byKind(agents, "codex")?.installed).toBe(true);
  });

  it("reports an agent that is not logged in, with the step to take", async () => {
    machine = fakeMachine(undefined, { FAKE_LOGGED_OUT: "1" });
    const agents = await registryOn(machine).detect();
    expect(agents.map((a) => [a.kind, a.loggedIn, a.reason])).toEqual([
      ["claude", false, "Claude Code is not logged in. Run `claude` on this computer and sign in."],
      ["codex", false, "Codex is not logged in. Run `codex login` on this computer."],
      [
        "agy",
        false,
        "Antigravity is not logged in. Run `agy` on this computer and sign in with Google.",
      ],
    ]);
  });

  it("flags a version older than the drivers support", async () => {
    machine = fakeMachine(["claude"], { FAKE_VERSION: "2.0.9" });
    const [claude] = await registryOn(machine).detect();
    expect(claude).toMatchObject({
      version: "2.0.9",
      outdated: true,
      reason: "Claude Code 2.0.9 is older than 2.1; update it.",
    });
  });
});

describe("usage", () => {
  it("normalizes each agent's own windows", async () => {
    machine = fakeMachine();
    const r = registryOn(machine);
    expect(await r.usage("claude")).toEqual({
      windows: [
        {
          id: "5h",
          label: "5-hour limit",
          usedPercent: 71.7,
          resetsAt: "2026-12-04T20:20:00.360Z",
        },
        {
          id: "weekly",
          label: "Weekly limit",
          usedPercent: 50,
          resetsAt: "2026-12-08T01:00:00.000Z",
        },
      ],
      plan: "max",
      account: "person@example.com",
    });
    expect(await r.usage("codex")).toMatchObject({
      windows: [
        { id: "5h", label: "5-hour limit", usedPercent: 12 },
        { id: "weekly", label: "Weekly limit", usedPercent: 40 },
      ],
      plan: "pro",
      account: "person@example.com",
    });
    expect(await r.usage("agy")).toEqual({
      windows: [
        {
          id: "gemini-weekly",
          label: "Weekly limit · Gemini Models",
          usedPercent: 43,
          resetsAt: "2026-12-08T10:40:25.000Z",
        },
        {
          id: "gemini-5h",
          label: "5-hour limit · Gemini Models",
          usedPercent: 0,
          resetsAt: "2026-12-04T21:39:44.000Z",
        },
        {
          id: "3p-weekly",
          label: "Weekly limit · Claude and GPT models",
          usedPercent: 100,
          resetsAt: "2026-12-06T05:32:11.000Z",
        },
      ],
    });
  });

  it("says why there are no numbers instead of inventing them", async () => {
    machine = fakeMachine(["claude", "codex", "agy"], { FAKE_LOGGED_OUT: "1" });
    const r = registryOn(machine);
    expect(await r.usage("claude")).toMatchObject({ unsupported: true });
    expect(await r.usage("codex")).toEqual({
      unsupported: true,
      reason: "Codex is not logged in. Run `codex login` on this computer.",
    });
    expect(await r.usage("agy")).toEqual({
      unsupported: true,
      reason: "Antigravity is not logged in. Run `agy` once and sign in.",
    });
    const none = fakeMachine([]);
    try {
      expect(await registryOn(none).usage("agy")).toEqual({
        unsupported: true,
        reason: "Antigravity is not installed on this computer: no `agy` on the login PATH.",
      });
    } finally {
      none.remove();
    }
    expect(agyUsageReport("not json")).toEqual({
      unsupported: true,
      reason: "Antigravity did not report its usage.",
    });
  });
});

describe("daemon with the real drivers", () => {
  it("runs a conversation through the installed CLI and ends its processes on close", async () => {
    machine = fakeMachine();
    const pidFile = join(machine.dir, "child.pid");
    // the daemon's own sockets never reach an agent
    const registry = new RealRegistry({
      env: {
        ...machine.env,
        FAKE_CHILD_PID_FILE: pidFile,
        CAPYBARA_SERVICE_EVENT_SOCKET: "/tmp/events.sock",
      },
      home: machine.dir,
    });
    const d = await startTestDaemon({ registry, home: machine.dir });
    try {
      const detect = (await admittedRequest(d.socketPath, { op: "detect" })) as Extract<
        AgentReply,
        { agents: unknown }
      >;
      expect(detect.agents.every((a) => a.installed && a.loggedIn)).toBe(true);
      expect(
        await admittedRequest(d.socketPath, {
          op: "start",
          conversationId: "real-1",
          kind: "codex",
          cwd: null,
          text: "hi",
          messageId: "real-1-m1",
        }),
      ).toEqual({ ok: true });
      await d.events.next(turnEnded("real-1"));
      expect(eventTypes(d.events, "real-1")).toEqual(["external_message", "external_turn"]);
      expect(machine.starts().at(-1)).toMatchObject({
        name: "codex",
        cwd: join(machine.dir, ".capybara/workspace/device"),
        capybaraEnv: [],
      });

      // a turn still running when the daemon exits: its agent's process tree goes with it
      rmSync(pidFile, { force: true });
      await admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "real-2",
        kind: "claude",
        cwd: null,
        text: "hold",
        messageId: "real-2-m1",
      });
      await until(() => existsSync(pidFile));
      const child = Number(readFileSync(pidFile, "utf8"));
      expect(alive(child)).toBe(true);
      await d.stop();
      await until(() => !alive(child));
    } finally {
      await d.stop();
      removeDir(d.stateDir);
    }
  });
});
