import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { RESTART_INTERRUPTED_MESSAGE, RESUME_FAILED_MESSAGE } from "../../daemon/sessions.js";
import {
  admittedRequest,
  removeDir,
  startTestDaemon,
  type TestDaemon,
  turnEnded,
} from "./helpers.js";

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
  it("closes the requests a restart left open as restarted, and refuses a late answer", async () => {
    let d = await boot(new FakeRegistry());
    await admittedRequest(d.socketPath, {
      op: "start",
      conversationId: "r3",
      kind: "claude",
      cwd: null,
      text: "ask before restart",
      messageId: "r3-m1",
    });
    await d.events.next((b) => b.conversationId === "r3" && b.state === "waiting");
    const requestId = d.events.bodies
      .flatMap((b) => b.events ?? [])
      .find((e) => e.type === "external_request")?.payload.requestId as string;
    await d.stop();

    d = await boot(new FakeRegistry());
    const closed = await d.events.next((b) =>
      (b.events ?? []).some((e) => e.type === "external_request_closed"),
    );
    expect(closed.conversationId).toBe("r3");
    expect(closed.events?.[0]?.payload).toEqual({ requestId, reason: "restarted" });
    await d.events.next(turnEnded("r3"));
    const states = d.events.bodies.filter((b) => b.state !== undefined).length;
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "r3",
        requestId,
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false, code: "tree_gone" });
    expect(d.events.bodies.filter((b) => b.state !== undefined)).toHaveLength(states);
    await d.stop();
    // a second restart closes nothing again
    d = await boot(new FakeRegistry());
    await admittedRequest(d.socketPath, '{"capybara":"roll-check"}');
    expect(
      d.events.bodies.filter((b) =>
        (b.events ?? []).some((e) => e.type === "external_request_closed"),
      ),
    ).toEqual([]);
  });

  it("resumes an idle session on the next message, or reports the session lost", async () => {
    let r = new FakeRegistry();
    let d = await boot(r);
    await admittedRequest(d.socketPath, {
      op: "start",
      conversationId: "r1",
      kind: "claude",
      cwd: process.cwd(),
      text: "one",
      messageId: "r1-m1",
    });
    await d.events.next(turnEnded("r1"));
    await d.stop();

    // the new process picks the session up: its driver resumes the stored driver session
    r = new FakeRegistry();
    d = await boot(r);
    expect(
      await admittedRequest(d.socketPath, {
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
    const reply = await admittedRequest(
      d.socketPath,
      {
        op: "send",
        conversationId: "r1",
        text: "three",
        messageId: "r1-m3",
        interrupt: false,
      },
      "resume",
    );
    expect(reply).toEqual({ ok: false, error: RESUME_FAILED_MESSAGE, reported: true });
    const failed = d.events.bodies
      .flatMap((b) => b.events ?? [])
      .find((e) => e.type === "external_turn");
    expect(parseExternalEvents([failed])).toEqual([failed]);
    expect(failed?.payload).toEqual({
      treeId: "resume",
      turnId: "r1-m3",
      state: "failed",
      error: RESUME_FAILED_MESSAGE,
    });
  });

  it("fails each interrupted turn with its original admission identity after restart", async () => {
    const r = new FakeRegistry();
    let d = await boot(r);
    await admittedRequest(
      d.socketPath,
      {
        op: "start",
        conversationId: "r2",
        kind: "codex",
        cwd: null,
        text: "hold on",
        messageId: "r2-m1",
      },
      "interrupted",
    );
    for (const messageId of ["r2-m2", "r2-m3"])
      expect(
        await admittedRequest(d.socketPath, {
          op: "send",
          conversationId: "r2",
          messageId,
          text: "hold queued",
          interrupt: false,
        }),
      ).toEqual({ ok: true });
    await d.stop(); // the turn never ended: the process went away with it

    const after = new FakeRegistry();
    d = await boot(after);
    const failed = await d.events.next((b) =>
      (b.events ?? []).some((e) => e.type === "external_turn"),
    );
    expect(failed.conversationId).toBe("r2");
    await d.events.next(turnEnded("r2"));
    const turns = d.events.bodies
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_turn");
    expect(parseExternalEvents(turns)).toEqual(turns);
    expect(turns.map((e) => e.payload)).toEqual(
      ["r2-m1", "r2-m2", "r2-m3"].map((turnId) => ({
        treeId: "interrupted",
        turnId,
        state: "failed",
        error: RESTART_INTERRUPTED_MESSAGE,
      })),
    );
    expect(await admittedRequest(d.socketPath, '{"capybara":"roll-check"}')).toEqual({
      busy: false,
    });
    // a request of the interrupted turn died with its process: an answer is refused, and no
    // agent is started just to take it
    const states = d.events.bodies.filter((b) => b.state !== undefined).length;
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "r2",
        requestId: "r2-t1-r",
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false, code: "tree_gone" });
    expect(after.drivers).toHaveLength(0);
    expect(d.events.bodies.filter((b) => b.state !== undefined)).toHaveLength(states);
    // the daemon still writes its outbox: it stops before its state directory goes
    await d.stop();
    current = undefined;
    removeDir(stateDir);
  });
});
