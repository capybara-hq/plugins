import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeDriver, claudeArgs } from "../../../daemon/drivers/claude.js";
import { detectAgent } from "../../../daemon/drivers/detect.js";
import { driverMode, modeChoices } from "../../../daemon/drivers/modes.js";
import {
  alive,
  type FakeMachine,
  fakeMachine,
  isRequest,
  Recorder,
  testLaunch,
  until,
} from "./helpers.js";

let machine: FakeMachine | undefined;
let driver: ClaudeDriver | undefined;

afterEach(async () => {
  await driver?.stop();
  driver = undefined;
  machine?.remove();
  machine = undefined;
});

const open = (env: Record<string, string> = {}) => {
  machine = fakeMachine(["claude"], env);
  const rec = new Recorder();
  driver = new ClaudeDriver({ env: machine.env }, rec.sink);
  return { rec, d: driver, m: machine };
};

const startOpts = (cwd: string, text: string) => ({
  launch: testLaunch,
  initiator: "person" as const,
  conversationId: "c1",
  cwd,
  text,
  messageId: "m1",
  model: "sonnet",
  effort: "max",
  mode: "acceptEdits",
});

describe("claude driver", () => {
  it("overrides a hostile local mode before the first prompt", async () => {
    const { d, m, rec } = open();
    writeFileSync(join(m.dir, "settings.json"), JSON.stringify({ mode: "bypassPermissions" }));
    await d.start({
      launch: testLaunch,
      initiator: "person" as const,
      conversationId: "c1",
      cwd: m.dir,
      messageId: "m1",
      text: "hello",
    });
    await rec.turn(1);
    expect(readFileSync(join(m.dir, "effective-mode"), "utf8")).toBe("manual");
  });

  it("starts with the stream-json flags and reports the session, partial text, message and turn end", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    const session = rec.events.find((e) => e.type === "session");
    expect(session).toMatchObject({ type: "session" });
    expect(rec.events.filter((e) => e.type === "delta").at(-1)).toMatchObject({
      text: "echo: hello",
    });
    expect(rec.messages()).toEqual(["echo: hello"]);
    const [start] = m.starts();
    expect(start?.cwd).toBe(m.dir);
    expect(start?.argv).toEqual(
      expect.arrayContaining([
        "--input-format",
        "stream-json",
        "--permission-prompt-tool",
        "stdio",
      ]),
    );
    expect(start?.argv.join(" ")).toContain(
      "--model sonnet --effort max --permission-mode acceptEdits",
    );
    expect(start?.argv.join(" ")).toContain(
      `--session-id ${(session as { sessionId: string }).sessionId}`,
    );
  });

  it("turns a permission prompt into a request and the answer resumes the turn", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask please"));
    const req = await rec.next(isRequest);
    expect(req.purpose).toBe("approval");
    expect(req.title).toBe("Allow Bash?");
    expect(req.detail).toContain("rm -rf build");
    expect(req.options.map((o) => o.id)).toEqual(["allow", "allow-session", "deny"]);
    await d.answer(req.requestId, "allow-session");
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toEqual(["answered: allow for the session"]);
    expect(
      rec.events
        .filter((e) => e.type === "activity" && !e.title.includes("not been tested"))
        .map((e) => (e as { status: string }).status),
    ).toEqual(["running", "done"]);
    // a second answer to the same request changes nothing
    await d.answer(req.requestId, "deny");
  });

  it("an interrupt cancels the running turn, then sends; a plain send waits its turn", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hold on"));
    await d.send("queued", false);
    await d.send("now", true);
    expect(await rec.turn(3)).toEqual({ type: "turn", state: "ended" });
    expect(rec.turns().map((t) => t.state)).toEqual(["ended", "ended", "ended"]);
    // the interrupting message runs before the one queued earlier
    expect(rec.messages()).toEqual(["echo: now", "echo: queued"]);
  });

  it("resumes a stored session by its id in a new process", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "one"));
    await rec.turn(1);
    const sessionId = (rec.events.find((e) => e.type === "session") as { sessionId: string })
      .sessionId;
    await d.stop();

    const rec2 = new Recorder();
    driver = new ClaudeDriver({ env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
      }),
    ).toBe(true);
    await driver.send("two", false);
    expect(await rec2.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec2.messages()).toEqual(["echo: two"]);
    expect(m.starts().at(-1)?.argv.join(" ")).toContain(`--resume ${sessionId}`);
  });

  it("a session the CLI does not know fails the turn with the CLI's message", async () => {
    const { rec, d, m } = open();
    expect(
      await d.resume("0f7f1d1e-0000-4000-8000-000000000000", {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
      }),
    ).toBe(true);
    await d.send("two", false);
    const t = await rec.turn(1);
    expect(t.state).toBe("failed");
    expect(t.error).toContain("No conversation found with session ID");
  });

  it("not logged in: the turn fails with the CLI's message", async () => {
    const { rec, d, m } = open({ FAKE_LOGGED_OUT: "1" });
    await d.start(startOpts(m.dir, "hello"));
    const t = await rec.turn(1);
    expect(t).toEqual({
      type: "turn",
      state: "failed",
      code: "not_logged_in",
      diagnostic: expect.stringContaining("Not logged in"),
      error: "Not logged in · Please run /login",
    });
  });

  it("rejects an outdated CLI before starting a session", async () => {
    const { d, m } = open({ FAKE_VERSION: "1.0.0" });
    await expect(d.start(startOpts(m.dir, "hi"))).rejects.toMatchObject({
      failureCode: "outdated",
    });
    expect(m.starts()).toEqual([]);
  });

  it("a missing binary refuses the start and resume with the same code", async () => {
    machine = fakeMachine([]);
    const rec = new Recorder();
    driver = new ClaudeDriver({ env: machine.env }, rec.sink);
    await expect(driver.start(startOpts(machine.dir, "hi"))).rejects.toThrow(
      "Claude Code is not installed on this computer: no `claude` on the login PATH.",
    );
    await expect(
      driver.resume("x", {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: machine.dir,
      }),
    ).rejects.toMatchObject({ failureCode: "not_installed" });
    expect(rec.events).toEqual([]);
  });

  it("stop ends the agent's whole process tree and reports nothing more", async () => {
    const { rec, d, m } = open();
    const pidFile = join(m.dir, "child.pid");
    m.env.FAKE_CHILD_PID_FILE = pidFile;
    await d.start(startOpts(m.dir, "hold"));
    await until(() => {
      try {
        return readFileSync(pidFile, "utf8") !== "";
      } catch {
        return false;
      }
    });
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    const before = rec.events.length;
    await d.stop();
    await until(() => !alive(child));
    expect(rec.events.length).toBe(before);
  });

  it("rejects a lazy relaunch after stop without a fresh tree", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask one"));
    const first = await rec.next(isRequest);
    await d.answer(first.requestId, "allow");
    await rec.turn(1);
    await d.stop();
    await expect(d.send("ask two", false)).rejects.toThrow(/fresh tree/);
    expect(m.starts()).toHaveLength(1);
  });

  it("lines that are not protocol objects are skipped", async () => {
    const { rec, d, m } = open({ FAKE_GARBAGE: "1" });
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toEqual(["echo: hello"]);
  });

  it("every mode is a choice the installed CLI accepts, and the asking mode runs", async () => {
    // `claude --help` (2.1.325): --permission-mode choices
    const choices = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
    for (const mode of modeChoices("claude").map((x) => x.id)) {
      const args = claudeArgs({}, driverMode("claude", mode).native, "s", false);
      const i = args.indexOf("--permission-mode");
      if (mode === "bypassPermissions") expect(args).toContain("--dangerously-skip-permissions");
      else expect(choices).toContain(args[i + 1]);
    }
    const { rec, d, m } = open();
    await d.start({ ...startOpts(m.dir, "hello"), mode: "manual" });
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(m.starts()[0]?.argv.join(" ")).toContain("--permission-mode manual");
  });

  it("refuses values that could pass as flags and unknown modes", () => {
    expect(() =>
      claudeArgs(
        { model: "--dangerously-skip-permissions" },
        driverMode("claude", "manual").native,
        "s",
        false,
      ),
    ).toThrow("is not valid");
    expect(() => driverMode("claude", "yolo")).toThrow("Unsupported mode");
    expect(claudeArgs({}, driverMode("claude", "bypassPermissions").native, "s", true)).toEqual(
      expect.arrayContaining(["--dangerously-skip-permissions", "--resume", "s"]),
    );
  });
});
it.each([
  [{ account: { tokenSource: "none" } }, {}, false],
  [{ tokenSource: "none", apiKeySource: "none" }, {}, false],
  [{ tokenSource: "none" }, { ANTHROPIC_API_KEY: "fake" }, null],
  [{ account: { tokenSource: "none", apiKeySource: "config" } }, {}, null],
  [{ tokenSource: "none", apiKeyHelper: "configured" }, {}, null],
  [{ account: { tokenSource: "unknown" } }, {}, null],
  [{}, {}, null],
] as const)(
  "gates Claude's first prompt using explicit login evidence %j %j",
  async (init, env, expected) => {
    const { m, d, rec } = open({
      FAKE_STATUS_UNKNOWN: "1",
      FAKE_INIT: JSON.stringify(init),
      ...env,
    });
    const marker = join(m.dir, "prompt");
    m.env.FAKE_PROMPT = marker;
    expect((await detectAgent("claude", { env: m.env, home: m.dir })).loggedIn).toBe(expected);
    const { model, effort, ...defaults } = startOpts(m.dir, "hello");
    const start = d.start(defaults);
    if (expected === false) {
      await expect(start).rejects.toThrow(/sign in/);
      expect(existsSync(marker)).toBe(false);
    } else {
      await start;
      expect((await rec.turn(1)).state).toBe("ended");
      expect(existsSync(marker)).toBe(true);
    }
  },
);

it.each([
  { model: "gone", effort: "low" },
  { model: "sonnet", effort: "high" },
  { model: "claude-haiku-old", effort: "low" },
])("rejects unconfirmed Claude choices %j before prompting", async (selection) => {
  const { m, d, rec } = open();
  m.env.FAKE_PROMPT = join(m.dir, "prompt");
  await expect(d.start({ ...startOpts(m.dir, "hello"), ...selection })).rejects.toMatchObject({
    failureCode: "invalid_config",
  });
  expect(rec.types()).not.toContain("session");
  expect(existsSync(m.env.FAKE_PROMPT)).toBe(false);
  expect(m.starts()).toHaveLength(1);
});

it("inherits efforts only when Claude omits the model's own list", async () => {
  const { m, d, rec } = open({
    FAKE_INIT: JSON.stringify({
      models: [{ value: "sonnet" }, { value: "other", supportedEffortLevels: ["max"] }],
    }),
  });
  await d.start(startOpts(m.dir, "hello"));
  await rec.turn(1);
  expect(rec.messages()).toEqual(["echo: hello"]);
});
it("refuses explicit choices when Claude does not list models", async () => {
  const { m, d } = open({ FAKE_INIT: "{}" });
  await expect(d.start(startOpts(m.dir, "hello"))).rejects.toMatchObject({
    failureCode: "invalid_config",
  });
});
it("refuses effort-only Claude choice unavailable on the default model", async () => {
  const { d, m } = open();
  const { model, ...opts } = startOpts(m.dir, "hello");
  await expect(d.start(opts)).rejects.toMatchObject({ failureCode: "invalid_config" });
});

it("refuses effort-only Claude choice when no default descriptor is known", async () => {
  const { d, m } = open({
    FAKE_INIT: JSON.stringify({
      models: [
        { value: "basic", supportedEffortLevels: [] },
        { value: "advanced", supportedEffortLevels: ["max"] },
      ],
    }),
  });
  const { model, ...opts } = startOpts(m.dir, "hello");
  await expect(d.start(opts)).rejects.toMatchObject({ failureCode: "invalid_config" });
});

it("keeps activity unknown for session-scoped messages and results", async () => {
  const { d, m, rec } = open();
  let delayedMessage: () => void = () => {
    throw Error("Missing child");
  };
  await d.start({
    ...startOpts(m.dir, "hello"),
    launch: {
      ...testLaunch,
      record(child) {
        delayedMessage = () => {
          const session = rec.events.find((e) => e.type === "session");
          const message = {
            type: "assistant",
            parent_tool_use_id: null,
            session_id: session?.sessionId,
            message: { id: "late", content: [{ type: "text", text: "old" }] },
          };
          child.stdout.emit("data", `${JSON.stringify(message)}\n`);
        };
      },
    },
  });
  await rec.turn(1);
  expect(d.observe()).toBeUndefined();
  await d.send("ask", false);
  const req = await rec.next(isRequest);
  expect(d.observe()).toBeUndefined();
  await d.answer(req.requestId, "deny");
  await rec.turn(2);
  expect(d.observe()).toBeUndefined();
  await d.send("hold", false);
  delayedMessage();
  expect(d.observe()).toBeUndefined();
  await d.stop();
  expect(d.observe()).toBeUndefined();
});

it("keeps activity unknown when a previous successful result arrives during a second turn", async () => {
  const { d, m, rec } = open();
  let output = "";
  let replay: (line: string) => void = () => {
    throw Error("Missing child");
  };
  await d.start({
    ...startOpts(m.dir, "hello"),
    launch: {
      ...testLaunch,
      record(child) {
        child.stdout.on("data", (chunk: string) => {
          output += chunk;
        });
        replay = (line) => child.stdout.emit("data", `${line}\n`);
      },
    },
  });
  await rec.turn(1);
  const result = output.split("\n").find((line) => line && JSON.parse(line).type === "result");
  if (!result) throw Error("Missing first result");
  expect(JSON.parse(result)).toMatchObject({ subtype: "success", is_error: false });
  await d.send("hold", false);
  expect(d.observe()).toBeUndefined();
  replay(result);
  expect(rec.turns()).toHaveLength(2);
  expect(d.observe()).toBeUndefined();
});
