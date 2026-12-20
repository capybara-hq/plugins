import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyDriver } from "../../../daemon/drivers/agy.js";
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
let driver: AgyDriver | undefined;

afterEach(async () => {
  await driver?.stop();
  driver = undefined;
  machine?.remove();
  machine = undefined;
});

const open = (env: Record<string, string> = {}) => {
  machine = fakeMachine(["agy"], env);
  const rec = new Recorder();
  driver = new AgyDriver({ env: machine.env }, rec.sink);
  return { rec, d: driver, m: machine };
};

const startOpts = (cwd: string, text: string, mode = "accept-edits") => ({
  launch: testLaunch,
  initiator: "person" as const,
  conversationId: "c1",
  cwd,
  text,
  messageId: "m1",
  model: "fake-model-high",
  mode,
});

describe("agy driver", () => {
  it("overrides a hostile local mode before the first prompt", async () => {
    const { d, m, rec } = open();
    writeFileSync(join(m.dir, "settings.json"), JSON.stringify({ mode: "yolo" }));
    await d.start({
      launch: testLaunch,
      initiator: "person" as const,
      conversationId: "c1",
      cwd: m.dir,
      messageId: "m1",
      text: "hello",
    });
    await rec.turn(1);
    expect(readFileSync(join(m.dir, "effective-mode"), "utf8")).toBe("default");
  });

  it("opens an ACP session and reports the session, partial text, message and turn end", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.events[0]).toMatchObject({ type: "session" });
    expect(rec.events.filter((e) => e.type === "delta").at(-1)).toMatchObject({
      text: "echo: hello",
    });
    expect(rec.messages()).toEqual(["echo: hello"]);
    expect(m.starts()).toEqual([{ name: "agy", argv: ["acp"], cwd: m.dir, capybaraEnv: [] }]);
  });

  it("yolo starts the agent with every prompt skipped; an unknown mode is refused", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hello", "yolo"));
    await rec.turn(1);
    expect(m.starts()[0]?.argv).toEqual(["acp", "--dangerously-skip-permissions"]);
    const other = new AgyDriver({ env: m.env }, new Recorder().sink);
    await expect(other.start(startOpts(m.dir, "hello", "bypassPermissions"))).rejects.toThrow(
      "Unsupported mode for this agent",
    );
  });

  it("turns a permission request into a request with the agent's options; the answer resumes", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask please"));
    const req = await rec.next(isRequest);
    expect(req.title).toBe("Run rm -rf build");
    expect(req.detail).toContain("rm -rf build");
    expect(req.options).toEqual([
      { decision: "allow", id: "proceed_once", label: { zh: "允许", en: "Allow" } },
      {
        decision: "allow-session",
        id: "proceed_always",
        label: { zh: "始终允许", en: "Always allow" },
      },
      { decision: "deny", id: "cancel", label: { zh: "拒绝", en: "Reject" } },
    ]);
    await d.answer(req.requestId, "proceed_always");
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toEqual(["answered: proceed_always"]);
    expect(rec.events.filter((e) => e.type === "activity")).toMatchObject([
      { status: "running", title: "rm -rf build" },
      { status: "done", detail: "removed" },
    ]);
  });

  it("an interrupt cancels the running turn, then sends; a plain send waits its turn", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hold on"));
    await d.send("queued", false);
    await d.send("now", true);
    await rec.turn(3);
    expect(rec.turns().map((t) => t.state)).toEqual(["ended", "ended", "ended"]);
    expect(rec.messages()).toEqual(["echo: now", "echo: queued"]);
  });

  it("resumes a stored session by its id in a new process, and refuses one it does not know", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "one"));
    await rec.turn(1);
    const sessionId = (rec.events[0] as { sessionId: string }).sessionId;
    await d.stop();

    const rec2 = new Recorder();
    driver = new AgyDriver({ env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
      }),
    ).toBe(true);
    await driver.send("two", false);
    await rec2.turn(1);
    expect(rec2.messages()).toEqual(["echo: two"]);

    const other = new AgyDriver({ env: m.env }, new Recorder().sink);
    expect(
      await other.resume("agy_unknown", {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c2",
        cwd: m.dir,
      }),
    ).toBe(false);
  });

  it("a new process uses new request and message ids", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask one"));
    const first = await rec.next(isRequest);
    await d.answer(first.requestId, "proceed_once");
    await rec.turn(1);
    const sessionId = (rec.events[0] as { sessionId: string }).sessionId;
    await d.stop();

    // a new driver (as after a daemon restart) resumes the session
    const rec2 = new Recorder();
    driver = new AgyDriver({ env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
      }),
    ).toBe(true);
    await driver.send("ask two", false);
    const second = await rec2.next(isRequest);
    expect(second.requestId).not.toBe(first.requestId);
    await driver.answer(second.requestId, "cancel");
    await rec2.turn(1);
    const ids = (r: Recorder) =>
      r.events.flatMap((e) =>
        e.type === "message" || e.type === "activity"
          ? [e.type === "message" ? e.messageId : e.activityId]
          : [],
      );
    for (const id of ids(rec2)) expect(ids(rec)).not.toContain(id);
  });

  it("refuses a mode the session does not offer", async () => {
    const { d, m } = open({ FAKE_AGY_MODES: "default,accept-edits,plan" });
    await expect(d.start(startOpts(m.dir, "hello", "auto"))).rejects.toThrow(
      'this session does not offer the mode "auto" (it offers default, accept-edits, plan).',
    );
  });

  it("lines that are not protocol objects are skipped", async () => {
    const { rec, d, m } = open({ FAKE_GARBAGE: "1" });
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toEqual(["echo: hello"]);
  });

  it("not logged in: the turn fails with the CLI's message", async () => {
    const { rec, d, m } = open({ FAKE_LOGGED_OUT: "1" });
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({
      type: "turn",
      state: "failed",
      error: "Authentication required",
    });
  });

  it("a missing binary refuses the start", async () => {
    machine = fakeMachine([]);
    const rec = new Recorder();
    driver = new AgyDriver({ env: machine.env }, rec.sink);
    await expect(driver.start(startOpts(machine.dir, "hi"))).rejects.toThrow(
      "Antigravity is not installed on this computer: no `agy` on the login PATH.",
    );
    expect(rec.events).toEqual([]);
  });

  it("stop ends the agent's whole process tree", async () => {
    const { d, m } = open();
    const pidFile = join(m.dir, "child.pid");
    m.env.FAKE_CHILD_PID_FILE = pidFile;
    await d.start(startOpts(m.dir, "hold"));
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    await d.stop();
    await until(() => !alive(child));
  });
});
