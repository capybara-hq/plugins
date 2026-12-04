import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import {
  REQUEST_CLOSED_MESSAGE,
  RESTART_INTERRUPTED_MESSAGE,
  RESUME_FAILED_MESSAGE,
} from "../../daemon/sessions.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon, turnEnded } from "./helpers.js";

const stateDir = mkdtempSync(join(tmpdir(), "cla-restart-"));
let current: TestDaemon | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

const boot = async (registry: FakeRegistry) => {
  current = await startTestDaemon({ stateDir, registry });
  return current;
};

describe("restart", () => {
  it("resumes an idle session on the next message, or reports the session lost", async () => {
    let r = new FakeRegistry();
    let d = await boot(r);
    await rawRequest(d.socketPath, {
      op: "start",
      conversationId: "r1",
      kind: "claude",
      cwd: "/p",
      text: "one",
      messageId: "r1-m1",
    });
    await d.events.next(turnEnded("r1"));
    await d.stop();

    // the new process picks the session up: its driver resumes the stored driver session
    r = new FakeRegistry();
    d = await boot(r);
    expect(
      await rawRequest(d.socketPath, {
        op: "send",
        conversationId: "r1",
        text: "two",
        messageId: "r1-m2",
        interrupt: false,
      }),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("r1"));
    expect(r.drivers[0]?.sessionId).toBe("fake-r1");
    expect(r.drivers[0]?.sent).toEqual(["two"]);
    await d.stop();

    // an agent that cannot resume: the person sees a failed turn, the call an error
    r = new FakeRegistry({ resumable: false });
    d = await boot(r);
    const reply = await rawRequest(d.socketPath, {
      op: "send",
      conversationId: "r1",
      text: "three",
      messageId: "r1-m3",
      interrupt: false,
    });
    expect(reply).toEqual({ ok: false, error: RESUME_FAILED_MESSAGE, reported: true });
    const failed = d.events.bodies
      .flatMap((b) => b.events ?? [])
      .find((e) => e.type === "external_turn");
    expect(failed?.payload).toEqual({ state: "failed", error: RESUME_FAILED_MESSAGE });
  });

  it("emits a failed turn for a turn the restart interrupted", async () => {
    const r = new FakeRegistry();
    let d = await boot(r);
    await rawRequest(d.socketPath, {
      op: "start",
      conversationId: "r2",
      kind: "codex",
      cwd: null,
      text: "hold on",
      messageId: "r2-m1",
    });
    await d.stop(); // the turn never ended: the process went away with it

    const after = new FakeRegistry();
    d = await boot(after);
    const failed = await d.events.next((b) =>
      (b.events ?? []).some((e) => e.type === "external_turn"),
    );
    expect(failed.conversationId).toBe("r2");
    expect(failed.events?.[0]?.payload).toEqual({
      state: "failed",
      error: RESTART_INTERRUPTED_MESSAGE,
    });
    await d.events.next(turnEnded("r2"));
    expect(await rawRequest(d.socketPath, '{"capybara":"roll-check"}')).toEqual({ busy: false });
    // a request of the interrupted turn died with its process: an answer is refused, and no
    // agent is started just to take it
    const states = d.events.bodies.filter((b) => b.state !== undefined).length;
    expect(
      await rawRequest(d.socketPath, {
        op: "answer",
        conversationId: "r2",
        requestId: "r2-t1-r",
        optionId: "allow",
      }),
    ).toEqual({ ok: false, error: REQUEST_CLOSED_MESSAGE, code: "request_closed" });
    expect(after.drivers).toHaveLength(0);
    expect(d.events.bodies.filter((b) => b.state !== undefined)).toHaveLength(states);
    // the daemon still writes its outbox: it stops before its state directory goes
    await d.stop();
    current = undefined;
    removeDir(stateDir);
  });
});
