import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpDescriptor } from "../../../daemon/agents/types.js";

import {
  detectAcpAgent,
  installSource,
  probeKey,
  probeLogin,
  recordAcpLogin,
} from "../../../daemon/drivers/detect.js";
import { parseVersion } from "../../../daemon/drivers/process.js";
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
    expect(agents.map((a) => a.kind)).toEqual([
      "claude",
      "codex",
      "agy",
      "copilot",
      "qwen",
      "kimi",
    ]);
    expect(byKind(agents, "claude")).toMatchObject({
      installed: true,
      version: "2.1.325",
      versionStatus: "unverified",
      minVersion: "2.1",
      outdated: false,
      loggedIn: true,
      models: [
        { id: "default", label: "Default (recommended)" },
        { id: "sonnet", label: "Sonnet", efforts: ["low", "max"] },
        { id: "claude-haiku-old", label: "Haiku (no effort)", efforts: [] },
      ],
      efforts: ["low", "medium", "high", "max"],
    });
    expect(byKind(agents, "claude")?.modes.map((m) => m.id)).toEqual([
      "manual",
      "plan",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ]);
    expect(byKind(agents, "claude")?.reason).toContain("not been tested");
    expect(byKind(agents, "codex")).toMatchObject({
      installed: true,
      version: "0.171.0-alpha.13.2",
      outdated: false,
      loggedIn: true,
      models: [{ id: "gpt-fake", label: "GPT Fake", efforts: ["low", "high"] }],
      efforts: ["low", "high"],
    });
    expect(byKind(agents, "codex")?.modes.map((m) => m.id)).toEqual([
      "read-only",
      "untrusted",
      "default",
      "full-access",
    ]);
    expect(byKind(agents, "agy")).toMatchObject({
      installed: true,
      version: "1.5.30",
      versionStatus: "unverified",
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
      checkedAt: expect.any(String),
      installed: false,
      minVersion: "2.1",
      testedUpTo: "unverified",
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
    expect(agents.filter((a) => a.installed).map((a) => [a.kind, a.loggedIn, a.reason])).toEqual([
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
    expect(await r.usage("agy")).toMatchObject({ unsupported: true });
  });

  it("says why there are no numbers instead of inventing them", async () => {
    machine = fakeMachine(["claude", "codex", "agy"], { FAKE_LOGGED_OUT: "1" });
    const r = registryOn(machine);
    expect(await r.usage("claude")).toMatchObject({ unsupported: true });
    expect(await r.usage("codex")).toEqual({
      unsupported: true,
      reason: "Codex is not logged in. Run `codex login` on this computer.",
    });
    expect(await r.usage("agy")).toMatchObject({ unsupported: true });
  });
  it.each([
    ["0", true],
    ["1", false],
    ["2", null],
  ] as const)("maps agy login --status exit %s", async (FAKE_LOGIN, expected) => {
    machine = fakeMachine(["agy"], { FAKE_LOGIN });
    expect(byKind(await registryOn(machine).detect(), "agy")).toMatchObject({
      loggedIn: expected,
      minVersion: "1.5.30",
      testedUpTo: "unverified",
    });
  });
  it("refuses agy below 1.5.30 before ACP", async () => {
    machine = fakeMachine(["agy"], { FAKE_VERSION: "1.5.29" });
    expect(byKind(await registryOn(machine).detect(), "agy")?.outdated).toBe(true);
    expect(machine.starts()).toEqual([]);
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
      expect(detect.agents.filter((a) => a.installed && a.loggedIn).map((a) => a.kind)).toEqual([
        "claude",
        "codex",
        "agy",
      ]);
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
      expect(eventTypes(d.events, "real-1")).toEqual([
        "external_notice",
        "external_message",
        "external_turn",
      ]);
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

const sample: AcpDescriptor<"agy"> = {
  kind: "agy",
  label: "Sample",
  binary: "sample",
  installSteps: "Install Sample.",
  minVersion: "1.2.2",
  testedUpTo: "1.2.3",
  version: (text) => (text.includes("retired") ? "legacy" : parseVersion(text)),
  agentName: /^Sample$/,
  acpArgs: ["acp"],
  stripEnv: [],
  accountEnv: ["ACCOUNT"],
  login: {
    args: ["status"],
    exit: { 0: true, 1: false },
    accept: (out) => out.trim() === "status",
  },
  loginSteps: "Sign in.",
  models: { args: ["models"], parse: (out) => [{ id: out.trim(), label: "Model" }] },
  options: {},
  errors: {},
  quirks: [],
};
function setup(extra: Record<string, string> = {}) {
  const m = fakeMachine([], extra);
  machine = m;
  const file = join(m.dir, "sample");
  symlinkSync(fileURLToPath(new URL("../../fixtures/bin/detection.mjs", import.meta.url)), file);
  const o = { env: m.env, home: m.dir };
  return { m, file, o, detect: (d = sample) => detectAcpAgent(d, o) };
}
describe("ACP detection", () => {
  it("shows install steps and refuses legacy before execution", async () => {
    const { m, detect } = setup();
    expect(await detect({ ...sample, binary: "missing" })).toMatchObject({
      installed: false,
      reason: expect.stringContaining("Install Sample"),
    });
    expect(await detect({ ...sample, preExecIdentity: () => "legacy" })).toMatchObject({
      installed: false,
      reason: expect.stringMatching(/legacy/i),
    });
    expect(m.starts()).toEqual([]);
  });
  it.each(["retired", "1.2.1", "1.2.4", "unknown"])("checks version %s", async (VERSION) => {
    const { detect, m } = setup({ VERSION });
    const a = await detect();
    expect(a.reason).toMatch(
      VERSION === "retired"
        ? /legacy/i
        : VERSION === "1.2.1"
          ? /older/
          : VERSION === "unknown"
            ? /did not report/
            : /newer/,
    );
    expect(a.outdated).toBe(VERSION === "1.2.1");
    if (a.outdated || VERSION === "retired") expect(m.starts()).toHaveLength(1);
  });
  it.each([
    ["0", true],
    ["1", false],
    ["2", null],
    ["signal", null],
    ["hang", null],
    ["bad", null],
  ] as const)("maps login %s", async (LOGIN, expected) => {
    const { o } = setup(LOGIN === "bad" ? { OUTPUT: "garbage" } : { LOGIN });
    expect((await detectAcpAgent(sample, { ...o, timeoutScale: 0.05 })).loggedIn).toBe(expected);
  });
  it("initializes only, in an empty temporary cwd; caches parsed evidence per account", async () => {
    const { m, file, o, detect } = setup({ ACCOUNT: "private-value" });
    const d = { ...sample, login: null };
    expect(await detect(d)).toMatchObject({
      installed: true,
      loggedIn: null,
      models: [{ id: "model", label: "Model" }],
      acp: { protocolVersion: 1, name: "Sample", capabilities: { loadSession: true } },
    });
    expect(JSON.parse(readFileSync(join(m.dir, "requests"), "utf8"))).toMatchObject({
      method: "initialize",
      files: [],
    });
    const cwd = m.starts().find((s) => s.name === "acp")?.cwd;
    expect(cwd).toBeTruthy();
    expect(existsSync(cwd ?? "")).toBe(false);
    await detect(d);
    expect(m.starts()).toHaveLength(3);
    const key = probeKey(d, file, o, ["acp"]);
    expect(key).not.toContain("private-value");
    expect(probeKey(d, file, o, ["other"])).not.toBe(key);
    expect(probeKey(d, file, { ...o, env: { ...o.env, HOME: "/other" } }, ["acp"])).not.toBe(key);
    recordAcpLogin(d, file, o, false);
    expect((await detect(d)).loggedIn).toBe(false);
    recordAcpLogin(d, file, o, true);
    expect((await detect(d)).loggedIn).toBeNull();
    o.env.ACCOUNT = "changed";
    expect((await detect(d)).loggedIn).toBeNull();
    expect(m.starts()).toHaveLength(6);
  });
  it.each([{ NAME: "Foreign" }, { PROTOCOL: "2" }, { HANG: "1" }])(
    "rejects invalid or hung ACP %j",
    async (extra) => {
      const { o, m } = setup(extra);
      const a = await detectAcpAgent(sample, { ...o, timeoutScale: 0.05 });
      expect(a.installed).toBe(false);
      expect(alive(JSON.parse(readFileSync(join(m.dir, "requests"), "utf8")).pid)).toBe(false);
    },
  );
});

describe("ACP probe freshness", () => {
  it("reports an unverified release even at the version floor", async () => {
    const { detect } = setup({ VERSION: "1.2.2" });
    expect((await detect({ ...sample, testedUpTo: "unverified" })).reason).toMatch(
      /not been tested/,
    );
  });
  it("shows turn auth errors only during detection, for at most a minute", async () => {
    const { o, file, detect } = setup();
    recordAcpLogin(sample, file, o, false);
    expect(await probeLogin(sample, file, o)).toBe(true);
    expect((await detect()).loggedIn).toBe(false);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60001);
    try {
      expect((await detect()).loggedIn).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
  it("rechecks failed initialization after a minute", async () => {
    const { o, detect } = setup({ PROTOCOL: "2" });
    expect((await detect()).installed).toBe(false);
    o.env.PROTOCOL = "1";
    expect((await detect()).installed).toBe(false);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60001);
    try {
      expect((await detect()).installed).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
  it("distinguishes paths, sizes and modification times", () => {
    const { m, o } = setup();
    const key = (path: string) => probeKey(sample, path, o, ["acp"]);
    const a = join(m.dir, "a"),
      b = join(m.dir, "b");
    for (const path of [a, b]) {
      writeFileSync(path, "1");
      utimesSync(path, 1, 1);
    }
    const original = key(a);
    expect(key(b)).not.toBe(original);
    utimesSync(a, 2, 2);
    expect(key(a)).not.toBe(original);
    writeFileSync(a, "22");
    utimesSync(a, 1, 1);
    expect(key(a)).not.toBe(original);
  });
});

it.each([true, false])("preserves an explicit Claude auth status of %s", async (loggedIn) => {
  machine = fakeMachine(["claude"], {
    ...(loggedIn ? {} : { FAKE_LOGGED_OUT: "1" }),
    FAKE_INIT: JSON.stringify(loggedIn ? { tokenSource: "none" } : { tokenSource: "configured" }),
  });
  expect(byKind(await registryOn(machine).detect(), "claude")?.loggedIn).toBe(loggedIn);
});

it.each([
  ["/opt/homebrew/Cellar/codex/1/bin/codex", "homebrew"],
  ["/usr/local/Caskroom/claude-code/1/claude", "homebrew"],
  ["/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js", "npm"],
  ["/Users/a/.asdf/shims/claude", "asdf"],
  ["/Users/a/.local/share/claude/versions/2.1.1", "official"],
  ["/Users/a/project/node_modules/.bin/claude", "unknown"],
  ["/usr/local/bin/claude", "unknown"],
])("infers the source of %s from the path alone", (path, source) =>
  expect(installSource(path)).toBe(source),
);
it("reports the resolved binary and check time for dedicated and ACP probes", async () => {
  machine = fakeMachine();
  const start = Date.now();
  const results = await registryOn(machine).detect();
  for (const kind of ["claude", "codex", "agy"]) {
    const row = byKind(results, kind);
    expect(row).toMatchObject({
      executablePath: realpathSync(join(machine.dir, kind)),
      installSource: "unknown",
      testedUpTo: "unverified",
      versionStatus: "unverified",
    });
    expect(Date.parse(row?.checkedAt ?? "")).toBeGreaterThanOrEqual(start);
  }
  expect(byKind(results, "kimi")?.checkedAt).toBeDefined();
});
