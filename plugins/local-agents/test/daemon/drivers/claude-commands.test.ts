import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDriver, claudeControl } from "../../../daemon/drivers/claude.js";
import { type FakeMachine, fakeMachine, isRequest, Recorder, testLaunch } from "./helpers.js";

let machine: FakeMachine;
const drivers: ClaudeDriver[] = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.stop();
  machine?.remove();
});

function open() {
  machine = fakeMachine(["claude"], {
    FAKE_INIT: JSON.stringify({ slash_commands: ["probe-only"] }),
  });
  const recorder = new Recorder();
  const driver = new ClaudeDriver({ env: machine.env }, recorder.sink);
  drivers.push(driver);
  let child!: ChildProcessWithoutNullStreams;
  let writes!: () => Record<string, unknown>[];
  const opts = {
    cwd: machine.dir,
    initiator: "person" as const,
    conversationId: "conversation",
    launch: {
      ...testLaunch,
      record(proc: ChildProcessWithoutNullStreams) {
        child = proc;
        const spy = vi.spyOn(proc.stdin, "write");
        writes = () => spy.mock.calls.map(([chunk]) => JSON.parse(String(chunk)));
      },
    },
  };
  const start = (text: string) => driver.start({ ...opts, text, messageId: "m" });
  const sessionId = () => {
    const session = recorder.events.find((event) => event.type === "session");
    if (!session) throw Error("Missing session");
    return session.sessionId;
  };
  const frame = (fields: Record<string, unknown>) => {
    child.stdout.emit(
      "data",
      `${JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: sessionId(),
        cwd: machine.dir,
        ...fields,
      })}\n`,
    );
  };
  return {
    driver,
    recorder,
    opts,
    start,
    frame,
    sessionId,
    child: () => child,
    writes: () => writes(),
  };
}

describe("Claude command evidence", () => {
  it("accepts only top-level system init names and replaces the list without extra events or writes", async () => {
    const { driver, recorder, start, frame, writes } = open();
    await start("hello");
    await recorder.turn(1);
    const events = [...recorder.events];
    expect(driver.commandSnapshot()).toBeUndefined();
    frame({ type: "assistant", slash_commands: ["fake"] });
    frame({ subtype: "status", slash_commands: ["fake"] });
    frame({ parent_tool_use_id: "tool", slash_commands: ["fake"] });
    expect(driver.commandSnapshot()).toBeUndefined();
    frame({ slash_commands: ["/review", "team:help"], skills: ["unrelated"] });
    const snapshot = driver.commandSnapshot();
    expect(snapshot).toEqual({
      source: "claude",
      commands: [{ name: "review" }, { name: "team:help" }],
    });
    snapshot?.commands.pop();
    expect(driver.commandSnapshot()?.commands).toHaveLength(2);
    frame({ slash_commands: ["duplicate", "DUPLICATE"] });
    expect(driver.commandSnapshot()).toBeUndefined();
    frame({ slash_commands: [] });
    expect(driver.commandSnapshot()?.commands).toEqual([]);
    frame({});
    expect(driver.commandSnapshot()).toBeUndefined();
    frame({ slash_commands: ["fresh"] });
    frame({ session_id: undefined, slash_commands: ["missing"] });
    expect(driver.commandSnapshot()).toBeUndefined();
    expect(recorder.events).toEqual(events);
    expect(writes().map((entry) => entry.type)).toEqual(["control_request", "user"]);
    expect(machine.starts()).toHaveLength(1);
  });

  it.each([{ cwd: "/elsewhere" }, { session_id: "changed" }])(
    "retires a changed binding %j",
    async (change) => {
      const { driver, recorder, start, frame } = open();
      await start("hello");
      await recorder.turn(1);
      frame({ slash_commands: ["original"] });
      expect(driver.commandSnapshot()).toBeDefined();
      frame({ ...change, slash_commands: ["wrong"] });
      expect(driver.commandSnapshot()).toBeUndefined();
      frame({ slash_commands: ["replayed"] });
      expect(driver.commandSnapshot()).toBeUndefined();
    },
  );

  it("requires fresh evidence after an account or settings change", async () => {
    const { driver, recorder, start, frame } = open();
    await start("hello");
    await recorder.turn(1);
    for (const change of [
      { type: "auth_status" },
      { subtype: "status", permissionMode: "plan" },
      { subtype: "status", model: "other" },
    ]) {
      frame({ slash_commands: ["original"] });
      expect(driver.commandSnapshot()).toBeDefined();
      frame(change);
      expect(driver.commandSnapshot()).toBeUndefined();
    }
    frame({ slash_commands: ["new"] });
    await driver.stop();
    expect(driver.commandSnapshot()).toBeUndefined();
  });

  it.each([
    { result: "Not logged in · Please run /login", code: "not_logged_in" },
    { result: "Network error", code: "network" },
  ])(
    "retires command evidence only for login loss on a failed result ($code)",
    async ({ result, code }) => {
      const { driver, recorder, start, frame, child } = open();
      await start("hello");
      await recorder.turn(1);
      frame({ slash_commands: ["current"] });
      const snapshot = driver.commandSnapshot();
      expect(snapshot?.commands).toEqual([{ name: "current" }]);
      await driver.send("hold", false);
      frame({ type: "result", subtype: "success", is_error: true, result });
      expect(await recorder.turn(2)).toMatchObject({
        state: "failed",
        code,
        error: result,
        diagnostic: result,
      });
      expect(child().exitCode).toBeNull();
      if (code === "network") {
        expect(driver.commandSnapshot()).toEqual(snapshot);
        return;
      }
      expect(driver.commandSnapshot()).toBeUndefined();
      frame({ slash_commands: ["late"] });
      expect(driver.commandSnapshot()).toBeUndefined();
    },
  );

  it("keeps a pending approval intact and ignores a separate control probe", async () => {
    const { driver, recorder, start, frame, writes } = open();
    await start("ask");
    const request = await recorder.next(isRequest);
    expect(driver.commandSnapshot()).toBeUndefined();
    frame({ slash_commands: ["only-this-session"] });
    const probe = await claudeControl(join(machine.dir, "claude"), [{ subtype: "initialize" }], {
      env: machine.env,
      cwd: machine.dir,
      timeoutMs: 10000,
    });
    expect(probe[0]).toMatchObject({ slash_commands: ["probe-only"] });
    expect(driver.commandSnapshot()?.commands).toEqual([{ name: "only-this-session" }]);
    expect(writes()).toHaveLength(2);
    expect(writes()[0]).toMatchObject({
      request_id: "login-init",
      request: { subtype: "initialize" },
    });
    expect(request.purpose).toBe("approval");
    expect(await driver.answer(request.requestId, "deny")).toBe(true);
    await recorder.turn(1);
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toMatchObject({
      type: "control_response",
      response: { response: { behavior: "deny" } },
    });
    expect(recorder.messages()).toEqual(["answered: deny"]);
    expect(JSON.stringify(recorder.events)).not.toContain("only-this-session");
  });

  it("discards late output after natural exit and starts a resumed process with no catalog", async () => {
    const { driver, recorder, start, frame, sessionId, child, opts } = open();
    await start("first");
    await recorder.turn(1);
    frame({ slash_commands: ["before"] });
    expect(driver.commandSnapshot()).toBeDefined();
    const id = sessionId();
    const oldChild = child();
    const listeners = oldChild.stdout.listeners("data");
    const closed = once(oldChild, "close");
    oldChild.stdin.end();
    await closed;
    expect(driver.commandSnapshot()).toBeUndefined();
    const next = new Recorder();
    const resumed = new ClaudeDriver({ env: machine.env }, next.sink);
    drivers.push(resumed);
    expect(await resumed.resume(id, opts)).toBe(true);
    await resumed.send("second", false);
    await next.turn(1);
    expect(resumed.commandSnapshot()).toBeUndefined();
    frame({ slash_commands: ["current"] });
    expect(resumed.commandSnapshot()?.commands).toEqual([{ name: "current" }]);
    const oldEvents = [...recorder.events];
    expect(listeners.length).toBeGreaterThan(0);
    for (const listener of listeners) {
      listener.call(
        oldChild.stdout,
        `${JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "late",
          slash_commands: ["old"],
        })}\n`,
      );
    }
    expect(driver.commandSnapshot()).toBeUndefined();
    expect(recorder.events).toEqual(oldEvents);
    expect(resumed.commandSnapshot()?.commands).toEqual([{ name: "current" }]);
  });
});
