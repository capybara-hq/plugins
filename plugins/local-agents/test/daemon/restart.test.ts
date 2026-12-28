import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  localAgentModeDigest,
  localAgentModePolicy,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import type { DriverSink } from "../../daemon/protocol.js";
import { RESUME_FAILED_MESSAGE, SessionStore } from "../../daemon/sessions.js";
import {
  admittedRequest,
  rawRequest,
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

  it.each([310, -1])(
    "closes approval once and never resumes with the old sample (used %i)",
    async (used) => {
      const conversationId = used < 0 ? "invalid" : "measured";
      const registry = new FakeRegistry();
      const create = registry.create.bind(registry);
      let emit: DriverSink | undefined;
      registry.create = (kind, sink) => {
        emit = sink;
        return create(kind, sink);
      };
      const d = await boot(registry);
      expect(
        await admittedRequest(
          d.socketPath,
          {
            op: "start",
            conversationId,
            kind: "codex",
            cwd: process.cwd(),
            text: "ask",
            messageId: "first",
          },
          `original-${conversationId}`,
        ),
      ).toEqual({ ok: true });
      await d.events.next((b) => b.conversationId === conversationId && b.state === "waiting");
      if (!emit) throw Error("Missing fake driver");
      const event = { type: "turn", state: "ended", contextWindow: { used, total: 9500 } } as const;
      emit(event);
      emit(event, "provider");
      emit(event, "first");
      emit({ ...event, contextWindow: { used: 9, total: 10 } }, "first");
      await d.events.next(turnEnded(conversationId));
      await d.stop();
      const events = d.events.bodies
        .filter((b) => b.conversationId === conversationId)
        .flatMap((b) => b.events ?? []);
      const expected = {
        treeId: `original-${conversationId}`,
        turnId: "first",
        state: "ended",
        ...(used >= 0 && { contextWindow: event.contextWindow }),
      };
      const relevant = events.filter((e) => e.type !== "external_activity");
      expect(relevant).toEqual([
        { type: "external_request", payload: expect.anything() },
        {
          type: "external_request_closed",
          payload: { requestId: relevant[0]?.payload.requestId, reason: "turn_ended" },
        },
        { type: "external_turn", payload: expected },
      ]);
      const dir = new SessionStore(stateDir).dir(conversationId);
      expect(readFileSync(join(dir, "meta.json"), "utf8")).not.toContain("contextWindow");
      expect(
        readFileSync(join(dir, "events.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual(events);
      const resumed = await boot(new FakeRegistry());
      const mode = localAgentModePolicy("codex", "person").mode;
      expect(
        await rawRequest(
          resumed.socketPath,
          {
            op: "send",
            conversationId,
            text: "two",
            messageId: "second",
            interrupt: false,
          },
          {
            service: "local-agents.agents",
            placementId: "placement",
            treeId: `fresh-${conversationId}`,
            orgId: "org",
            accountId: "owner",
            deviceId: "device",
            conversationId,
            agent: "codex",
            initiator: "person",
            root: process.cwd(),
            cwd: process.cwd(),
            mode,
            modeDigest: localAgentModeDigest("codex", mode),
            action: { kind: "launch", messageId: "second" },
          },
        ),
      ).toEqual({ ok: true });
      await resumed.events.next(turnEnded(conversationId));
      expect(
        resumed.events.bodies
          .flatMap((b) => b.events ?? [])
          .filter((e) => e.type === "external_turn"),
      ).toEqual([
        {
          type: "external_turn",
          payload: { treeId: `fresh-${conversationId}`, turnId: "second", state: "ended" },
        },
      ]);
    },
  );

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
      code: "resume_failed",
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
        code: "process_exited",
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
