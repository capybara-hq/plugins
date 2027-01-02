import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agy } from "../../../daemon/agents/agy.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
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
let driver: AcpDriver | undefined;

afterEach(async () => {
  await driver?.stop();
  driver = undefined;
  machine?.remove();
  machine = undefined;
});

const open = (env: Record<string, string> = {}) => {
  machine = fakeMachine(["agy"], env);
  const rec = new Recorder();
  driver = new AcpDriver(agy, { env: machine.env }, rec.sink);
  return { rec, d: driver, m: machine };
};

const startOpts = (cwd: string, text: string, mode = "accept-edits") => ({
  launch: { ...testLaunch, async persist() {} },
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
      launch: { ...testLaunch, async persist() {} },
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
    expect(d.observe()).toBe("idle");
    expect(d.resumeEvidence?.()?.disposition).toBe("attempt");
    expect(rec.events.find((e) => e.type === "session")).toMatchObject({ type: "session" });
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
    const other = new AcpDriver(agy, { env: m.env }, new Recorder().sink);
    await expect(other.start(startOpts(m.dir, "hello", "bypassPermissions"))).rejects.toThrow(
      "Unsupported mode for this agent",
    );
  });

  it("turns a permission request into a request with the agent's options; the answer resumes", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask please"));
    const req = await rec.next(isRequest);
    expect(req.purpose).toBe("approval");
    expect(req.title).toBe("Run rm -rf build");
    expect(req.review?.text).toContain("rm -rf build");
    expect(req.options).toMatchObject([
      { id: "o1", decision: "allow" },
      { id: "o2", decision: "deny" },
    ]);
    await d.answer(req.requestId, "o1", allowProof(req, "o1"));
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toEqual(["answered: proceed_once"]);
    expect(
      rec.events.filter((e) => e.type === "activity" && !e.title.includes("not been tested")),
    ).toMatchObject([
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
    const sessionId = (rec.events.find((e) => e.type === "session") as { sessionId: string })
      .sessionId;
    await d.stop();

    const rec2 = new Recorder();
    driver = new AcpDriver(agy, { env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: { ...testLaunch, async persist() {} },
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
        storedCwd: m.dir,
      }),
    ).toBe(true);
    await driver.send("two", false);
    await rec2.turn(1);
    expect(rec2.messages()).toEqual(["echo: two"]);

    const other = new AcpDriver(agy, { env: m.env }, new Recorder().sink);
    await expect(
      other.resume("agy_unknown", {
        launch: { ...testLaunch, async persist() {} },
        initiator: "person" as const,
        conversationId: "c2",
        cwd: m.dir,
        storedCwd: m.dir,
      }),
    ).rejects.toThrow("Session not found");
  });

  it("a new process uses new request and message ids", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask one"));
    const first = await rec.next(isRequest);
    await d.answer(first.requestId, "o1", allowProof(first, "o1"));
    await rec.turn(1);
    const sessionId = (rec.events.find((e) => e.type === "session") as { sessionId: string })
      .sessionId;
    await d.stop();

    // a new driver (as after a daemon restart) resumes the session
    const rec2 = new Recorder();
    driver = new AcpDriver(agy, { env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: { ...testLaunch, async persist() {} },
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
        storedCwd: m.dir,
      }),
    ).toBe(true);
    await driver.send("ask two", false);
    const second = await rec2.next(isRequest);
    expect(second.requestId).not.toBe(first.requestId);
    await driver.answer(second.requestId, "o2");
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

  it("refuses a logged-out launch before ACP", async () => {
    const { d, m } = open({ FAKE_LOGGED_OUT: "1" });
    await expect(d.start(startOpts(m.dir, "hello"))).rejects.toThrow("sign in");
    expect(m.starts()).toEqual([]);
  });
  it("a missing binary refuses the start", async () => {
    machine = fakeMachine([]);
    const rec = new Recorder();
    driver = new AcpDriver(agy, { env: machine.env }, rec.sink);
    await expect(driver.start(startOpts(machine.dir, "hi"))).rejects.toThrow(
      "Antigravity is not installed on this computer.",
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
