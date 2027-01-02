import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDriver, claudeArgs } from "../../../daemon/drivers/claude.js";
import { detectAgent } from "../../../daemon/drivers/detect.js";
import { driverMode, modeChoices } from "../../../daemon/drivers/modes.js";
import {
  alive,
  allowProof,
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
    expect(req.review?.text).toContain("rm -rf build");
    expect(req.options.map((o) => o.id)).toEqual(["allow", "allow-session", "deny"]);
    await d.answer(req.requestId, "allow-session", allowProof(req, "allow-session"));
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
    await d.answer(first.requestId, "allow", allowProof(first, "allow"));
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

// Keep the fixture busy and drive its output explicitly, including out-of-order records.
async function heldClaude(observationChanged = () => {}) {
  const { d, rec, m } = open({ FAKE_IGNORE_INTERRUPT: "1" });
  type Frame = Record<string, unknown>;
  let emit!: (frame: Frame) => void;
  let interrupted!: Promise<void>;
  let initialized!: Promise<void>;
  let inputs!: () => { uuid: string; session_id: string; message: unknown }[];
  await d.start({
    ...startOpts(m.dir, "hold"),
    launch: {
      ...testLaunch,
      observationChanged,
      record(child) {
        const waitForLine = (marker: string) =>
          new Promise<void>((resolve) => {
            let output = "";
            const onData = (chunk: string) => {
              output += chunk;
              const lines = output.split("\n");
              output = lines.pop() ?? "";
              if (lines.some((line) => line.includes(marker))) {
                child.stdout.off("data", onData);
                resolve();
              }
            };
            child.stdout.on("data", onData);
          });
        initialized = waitForLine('"subtype":"init"');
        interrupted = waitForLine('"request_id":"cap-1"');
        const writes = vi.spyOn(child.stdin, "write");
        inputs = () =>
          writes.mock.calls
            .map(([chunk]) => JSON.parse(String(chunk)))
            .filter((frame) => frame.type === "user");
        emit = (frame) => child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
      },
    },
  });
  // Drain the real fixture init before injecting a different session.
  await initialized;
  const input = (index: number) => {
    const sent = inputs()[index];
    if (!sent) throw Error("Missing input");
    return sent;
  };
  const echo = (index: number) => ({
    session_id: input(index).session_id,
    user_message_uuid: input(index).uuid,
  });
  const result = (index: number) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    ...echo(index),
  });
  const stream = (index: number) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "message_start", message: { id: "m" } },
    ...echo(index),
  });
  return { d, m, rec, inputs, input, emit, interrupted, result, stream };
}

it("correlates distinct sends of the same text without exposing the UUID in the prompt or events", async () => {
  const { d, rec, emit, inputs, input, stream, result } = await heldClaude();
  const first = input(0);
  expect(first.uuid).toMatch(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  expect(first.message).toEqual({ role: "user", content: [{ type: "text", text: "hold" }] });
  await d.send("hold", false);
  expect(inputs()).toHaveLength(1);
  expect(d.observe()).toBeUndefined();
  emit(stream(0));
  expect(d.observe()).toBe("running");
  emit(result(0));
  expect(d.observe()).toBeUndefined();
  expect(input(1).uuid).not.toEqual(first.uuid);
  expect(input(1).message).toEqual(first.message);
  emit(stream(0));
  emit(result(0));
  emit({ ...result(0), subtype: "error_during_execution", is_error: true });
  expect(rec.turns()).toHaveLength(1);
  expect(d.observe()).toBeUndefined();
  emit({
    ...stream(1),
    type: "assistant",
    message: { id: "msg", content: [{ type: "text", text: "reply" }] },
    user_message_uuids: [input(1).uuid],
  });
  expect(d.observe()).toBe("running");
  emit({ ...result(1), user_message_uuids: [input(1).uuid] });
  expect(d.observe()).toBe("idle");
  expect(rec.messages()).toEqual(["reply"]);
  for (const { uuid } of inputs()) expect(JSON.stringify(rec.events)).not.toContain(uuid);
  await d.stop();
  emit(stream(1));
  expect(d.observe()).toBeUndefined();
});

it("does not attribute a ping, child output, invalid echo or foreign session to the current input", async () => {
  const { d, rec, emit, stream, result } = await heldClaude();
  for (const patch of [
    { event: { type: "ping" } },
    { event: {} },
    { event: { type: "unknown" } },
    { parent_tool_use_id: "child" },
    { session_id: "other" },
    { session_id: undefined },
    { user_message_uuid: null },
    { user_message_uuids: [] },
    { user_message_uuids: "invalid" },
    { resume_reason: "interrupted" },
    { type: "assistant", message: {} },
  ]) {
    emit({ ...stream(0), ...patch });
    expect(d.observe()).toBeUndefined();
  }
  emit({ ...result(0), parent_tool_use_id: "child" });
  emit({ ...result(0), session_id: "other" });
  expect(rec.turns()).toHaveLength(0);
  emit(stream(0));
  expect(d.observe()).toBe("running");
  emit({ ...result(0), is_error: true, result: "failed" });
  expect(rec.turns()[0]?.state).toBe("failed");
  expect(d.observe()).toBeUndefined();
});

it("keeps uncorrelated, merged and malformed results unknown", async () => {
  const { d, rec, emit, stream, result, input } = await heldClaude();
  emit(stream(0));
  expect(d.observe()).toBe("running");
  emit({ ...result(0), user_message_uuid: undefined });
  expect(d.observe()).toBeUndefined();
  await d.send("hold", false);
  const ids = [input(0).uuid, input(1).uuid];
  emit({ ...stream(1), user_message_uuids: ids });
  expect(d.observe()).toBeUndefined();
  emit({ ...result(1), user_message_uuids: ids });
  expect(rec.turns()).toHaveLength(2);
  expect(d.observe()).toBeUndefined();
  await d.send("hold", false);
  emit(stream(2));
  emit(result(0));
  emit({ ...result(2), session_id: "other", user_message_uuids: null });
  expect(d.observe()).toBe("running");
  emit({ ...result(2), user_message_uuids: null });
  expect(d.observe()).toBeUndefined();
  expect(rec.turns()).toHaveLength(2);
  emit(stream(2));
  expect(d.observe()).toBeUndefined();
  emit(result(2));
  expect(rec.turns()).toHaveLength(3);
  expect(d.observe()).toBe("idle");
});

it("rejects a stale result while waiting for permission or an interrupt", async () => {
  const { d, rec, emit, interrupted, stream, result } = await heldClaude();
  emit(result(0));
  await d.send("hold", false);
  emit(stream(1));
  emit({
    type: "control_request",
    request_id: "ask",
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
  });
  const req = await rec.next(isRequest);
  expect(d.observe()).toBeUndefined();
  emit(result(0));
  expect(rec.turns()).toHaveLength(1);
  expect(await d.answer(req.requestId, "deny")).toBe(true);
  const interrupt = d.send("hold", true);
  await interrupted;
  emit({ ...result(0), is_error: true });
  expect(rec.turns()).toHaveLength(1);
  emit({ ...result(1), is_error: true });
  await interrupt;
  expect(rec.turns().map((t) => t.state)).toEqual(["ended", "ended"]);
  expect(d.observe()).toBeUndefined();
  emit(result(2));
  expect(d.observe()).toBe("idle");
});

it("keeps approvals on an old UUID list or an unsolicited session change", async () => {
  const { d, rec, input, emit, stream, result } = await heldClaude();
  emit(result(0));
  await d.send("hold", false);
  emit(stream(1));
  emit({
    type: "control_request",
    request_id: "ask",
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
  });
  const req = await rec.next(isRequest);
  emit({ ...result(0), user_message_uuid: undefined, user_message_uuids: [input(0).uuid] });
  emit({ ...result(1), user_message_uuids: [input(0).uuid] });
  emit({ ...result(0), user_message_uuids: [input(1).uuid] });
  emit({ ...result(1), user_message_uuid: undefined, user_message_uuids: [input(1).uuid] });
  for (const bad of [input(1).uuid, "bad", "", 1, null]) {
    emit({ ...result(1), user_message_uuids: [bad, input(1).uuid] });
  }
  expect(rec.turns()).toHaveLength(1);
  emit({ type: "system", subtype: "init", session_id: "other" });
  for (const session_id of [input(0).session_id, "other"]) {
    emit({ ...result(0), session_id });
    emit({ ...result(0), session_id, user_message_uuid: undefined });
  }
  expect(rec.turns()).toHaveLength(1);
  expect(await d.answer(req.requestId, "deny")).toBe(true);
  expect(d.observe()).toBeUndefined();
  emit({ ...result(1), session_id: "other" });
  expect(rec.turns()).toHaveLength(2);
  expect(d.observe()).toBeUndefined();
});

it("lets a legacy process finish under its new session identity without an input echo", async () => {
  const { d, rec, emit, result } = await heldClaude();
  emit({ type: "system", subtype: "init", session_id: "new" });
  emit({ ...result(0), user_message_uuid: undefined });
  expect(rec.turns()).toHaveLength(0);
  emit({ ...result(0), session_id: "new", user_message_uuid: undefined });
  expect(rec.turns()).toHaveLength(1);
  expect(d.observe()).toBeUndefined();
});

it.each(["error", "interrupt", "success"])(
  "keeps untagged output after an acknowledged session changes (%s)",
  async (kind) => {
    const { d, rec, emit, stream, result, interrupted } = await heldClaude();
    emit(stream(0));
    expect(d.observe()).toBe("running");
    emit({ type: "system", subtype: "init", session_id: "new" });
    expect(d.observe()).toBeUndefined();
    const current = { session_id: "new", user_message_uuid: undefined };
    emit({ ...stream(0), ...current });
    emit({
      ...stream(0),
      ...current,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "new text" },
      },
    });
    expect(rec.events).toContainEqual(expect.objectContaining({ type: "delta", text: "new text" }));
    const next = kind === "interrupt" ? d.send("hold", true) : undefined;
    if (next) await interrupted;
    emit({ ...result(0), is_error: true });
    expect(rec.turns()).toHaveLength(0);
    emit({ ...result(0), ...current, is_error: kind !== "success" });
    await next;
    expect(rec.turns().map((t) => t.state)).toEqual([kind === "error" ? "failed" : "ended"]);
    expect(d.observe()).toBeUndefined();
  },
);

async function awaitingDecision(acknowledged = true) {
  const held = await heldClaude();
  held.emit(held.result(0));
  await held.d.send("hold", false);
  if (acknowledged) held.emit(held.stream(1));
  held.emit({
    type: "control_request",
    request_id: "ask",
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
  });
  const { requestId } = await held.rec.next(isRequest);
  const untagged = { ...held.result(0), user_message_uuid: undefined };
  return { ...held, requestId, untagged };
}

it("withdraws activity on a conflicting terminal without releasing the decision or queue", async () => {
  const { d, rec, emit, inputs, result, input, requestId } = await awaitingDecision();
  await d.send("hold", false);
  emit({ ...result(0), user_message_uuids: [input(1).uuid] });
  expect(rec.turns()).toHaveLength(1);
  expect(inputs()).toHaveLength(2);
  expect(await d.answer(requestId, "deny")).toBe(true);
  expect(d.observe()).toBeUndefined();
  emit(result(1));
  expect(inputs()).toHaveLength(3);
  emit(result(2));
  expect(d.observe()).toBe("idle");
});

it("keeps an acknowledged turn and its queued successor waiting through an untagged success", async () => {
  const { d, rec, emit, inputs, result, requestId, untagged } = await awaitingDecision();
  await d.send("hold", false);
  emit(untagged);
  emit({ ...untagged, session_id: undefined });
  expect(rec.turns()).toHaveLength(1);
  expect(inputs()).toHaveLength(2);
  expect(d.observe()).toBeUndefined();
  expect(await d.answer(requestId, "deny")).toBe(true);
  expect(await d.answer(requestId, "deny")).toBe(false);
  expect(inputs()).toHaveLength(2);
  emit(result(1));
  expect(rec.turns()).toHaveLength(2);
  expect(inputs()).toHaveLength(3);
  emit(result(2));
  expect(d.observe()).toBe("idle");
});

it("accepts an untagged completion after the decision is cancelled", async () => {
  const { d, rec, emit, requestId, untagged } = await awaitingDecision();
  emit(untagged);
  expect(rec.turns()).toHaveLength(1);
  emit({ type: "control_cancel_request", request_id: "ask" });
  expect(await d.answer(requestId, "deny")).toBe(false);
  emit(untagged);
  expect(rec.turns()).toHaveLength(2);
  expect(d.observe()).toBeUndefined();
});

it.each(["legacy", "error", "interrupt"])(
  "still ends a pending turn on an untagged %s result",
  async (kind) => {
    const { d, rec, emit, requestId, untagged, interrupted } = await awaitingDecision(
      kind !== "legacy",
    );
    const next = kind === "interrupt" ? d.send("hold", true) : undefined;
    if (next) await interrupted;
    emit({ ...untagged, is_error: kind === "error" });
    await next;
    expect(rec.turns().map((turn) => turn.state)).toEqual([
      "ended",
      kind === "error" ? "failed" : "ended",
    ]);
    expect(await d.answer(requestId, "deny")).toBe(false);
    expect(d.observe()).toBeUndefined();
  },
);

it.each(["before", "after"])(
  "protects a decision when session init changes %s the current input acknowledgement",
  async (order) => {
    const { d, rec, emit, stream, result, inputs } = await heldClaude();
    const changed = { type: "system", subtype: "init", session_id: "new" };
    if (order === "before") emit(changed);
    emit({ ...stream(0), session_id: order === "before" ? "new" : stream(0).session_id });
    if (order === "after") emit(changed);
    expect(d.observe()).toBeUndefined();
    emit({
      type: "control_request",
      request_id: "ask",
      request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
    });
    const req = await rec.next(isRequest);
    await d.send("hold", false);
    emit({ ...result(0), session_id: "new", user_message_uuid: undefined });
    expect(rec.turns()).toHaveLength(0);
    expect(inputs()).toHaveLength(1);
    expect(await d.answer(req.requestId, "deny")).toBe(true);
    expect(d.observe()).toBeUndefined();
    emit({ ...result(0), session_id: "new" });
    expect(rec.turns()).toHaveLength(1);
    expect(inputs()).toHaveLength(2);
    expect(d.observe()).toBeUndefined();
  },
);

it("requires an exact Claude success after allocation and discards it on a session change", async () => {
  const { d, m, input, emit, result } = await heldClaude();
  expect(d.resumeEvidence()).toBeUndefined();
  emit({ ...result(0), session_id: "foreign" });
  expect(d.resumeEvidence()).toBeUndefined();
  emit(result(0));
  const proof = d.resumeEvidence();
  expect(proof).toEqual({ sessionId: input(0).session_id, cwd: m.dir, disposition: "attempt" });
  expect(Object.isFrozen(proof)).toBe(true);
  emit({ type: "system", subtype: "init", session_id: "new" });
  expect(d.resumeEvidence()).toBeUndefined();
  emit({ type: "system", subtype: "init", session_id: input(0).session_id });
  await d.stop();
  expect(d.resumeEvidence()).toBeUndefined();
});
it("never infers Claude recoverability from a failure or an untagged result", async () => {
  const { d, emit, result } = await heldClaude();
  emit({ ...result(0), subtype: "error_during_execution", is_error: true });
  expect(d.resumeEvidence()).toBeUndefined();
  await d.send("hold", false);
  emit({ ...result(1), user_message_uuid: undefined });
  expect(d.resumeEvidence()).toBeUndefined();
});

it.each(["before", "after"])(
  "withdraws recovery on a same-session cwd conflict %s Claude success",
  async (timing) => {
    const { d, emit, input, result, m, rec } = await heldClaude();
    const init = { type: "system", subtype: "init", session_id: input(0).session_id };
    emit({ ...init, cwd: m.dir });
    if (timing === "before") emit({ ...init, cwd: "/different" });
    emit(result(0));
    if (timing === "after") {
      expect(d.resumeEvidence()?.disposition).toBe("attempt");
      emit({ ...init, cwd: "/different" });
    }
    emit({ ...init, cwd: m.dir });
    expect(rec.turns()).toHaveLength(1);
    expect(d.resumeEvidence()).toBeUndefined();
  },
);

it("signals confirmed activity once through repeated output and withdraws ambiguous evidence", async () => {
  const changed = vi.fn();
  const { d, emit, stream, result } = await heldClaude(changed);
  expect(changed).not.toHaveBeenCalled();
  for (let i = 0; i < 100; i++) emit(stream(0));
  expect(changed).toHaveBeenCalledOnce();
  emit({ ...result(0), user_message_uuids: null });
  expect(d.observe()).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(2);
  emit(stream(0));
  expect(changed).toHaveBeenCalledTimes(2);
  emit(result(0));
  expect(d.observe()).toBe("idle");
  expect(changed).toHaveBeenCalledTimes(3);
  await d.send("hold", false);
  expect(changed).toHaveBeenCalledTimes(4);
  emit(stream(0));
  expect(changed).toHaveBeenCalledTimes(4);
});

it("withdraws idle synchronously for late Claude requests and restores only after the last cancellation", async () => {
  const changed = vi.fn();
  const { d, emit, result, stream } = await heldClaude(changed);
  emit(stream(0));
  emit(result(0));
  expect(d.observe()).toBe("idle");
  changed.mockClear();
  for (const id of ["a", "b"]) {
    emit({
      type: "control_request",
      request_id: id,
      request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
    });
    expect(d.observe()).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
  }
  emit({ type: "control_cancel_request", request_id: "a" });
  expect(changed).toHaveBeenCalledOnce();
  emit({ type: "control_cancel_request", request_id: "b" });
  expect(d.observe()).toBe("idle");
  expect(changed).toHaveBeenCalledTimes(2);
});

it("fences idle command reads across Claude approvals and later turns", async () => {
  const { d, m, input, emit, result, stream } = await heldClaude();
  const id = input(0).session_id;
  const scope = {
    sessionId: id,
    agent: "claude",
    conversationId: "c1",
    cwd: m.dir,
    mode: "acceptEdits",
    model: "sonnet",
    effort: "max",
    turnId: null,
  } as const;
  const init = {
    type: "system",
    subtype: "init",
    session_id: id,
    model: "sonnet",
    slash_commands: ["help"],
  };
  emit(stream(0));
  emit(init);
  expect(d.idleCommands(scope)).toBeUndefined();
  emit(result(0));
  const first = d.idleCommands(scope);
  expect(first?.observation).toEqual({
    state: "reported",
    source: "claude",
    commands: [{ name: "help" }],
  });
  emit(init);
  expect(first?.current()).toBe(false);
  for (const conflict of [{ permissionMode: "plan" }, { model: "other" }, { effort: "low" }]) {
    emit({ ...init, ...conflict });
    expect(d.idleCommands(scope)).toBeUndefined();
    emit({ type: "system", subtype: "init", session_id: id, slash_commands: ["help"] });
    expect(d.idleCommands(scope)).toBeUndefined();
    emit({ ...init, permissionMode: "acceptEdits", effort: "max" });
    expect(d.idleCommands(scope)?.current()).toBe(true);
    emit({ ...init, subtype: "status", ...conflict });
    emit({ type: "system", subtype: "init", session_id: id, slash_commands: ["help"] });
    expect(d.idleCommands(scope)).toBeUndefined();
    emit({ ...init, permissionMode: "acceptEdits", effort: "max" });
  }
  const second = d.idleCommands(scope);
  expect(second?.current()).toBe(true);
  emit({
    type: "control_request",
    request_id: "late",
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
  });
  expect(d.idleCommands(scope)).toBeUndefined();
  emit({ type: "control_cancel_request", request_id: "late" });
  expect(second?.current()).toBe(false);
  const last = d.idleCommands(scope);
  expect(last?.current()).toBe(true);
  await d.send("hold", false);
  emit(result(1));
  expect(last?.current()).toBe(false);
});
