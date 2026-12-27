import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXTERNAL_EVENT_ID_RE,
  EXTERNAL_EVENT_LIMITS,
  encodeConversationDeleted,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DELTA_INTERVAL_MS } from "../../daemon/events.js";
import { FakeRegistry, fakeDetection } from "../../daemon/fake-driver.js";
import type { AgentReply } from "../../daemon/protocol.js";
import {
  admittedRequest,
  type Body,
  eventTypes,
  removeDir,
  startTestDaemon,
  type TestDaemon,
  turnEnded,
} from "./helpers.js";

let d: TestDaemon;
const registry = new FakeRegistry();

beforeAll(async () => {
  d = await startTestDaemon({ registry });
});

afterAll(async () => {
  await d?.stop();
  if (d) removeDir(d.stateDir);
});

const start = (conversationId: string, text: string, cwd: string | null = process.cwd()) =>
  admittedRequest(d.socketPath, {
    op: "start",
    conversationId,
    kind: "claude",
    cwd,
    text,
    messageId: `${conversationId}-m1`,
  });
const send = (conversationId: string, text: string, messageId: string, interrupt = false) =>
  admittedRequest(d.socketPath, { op: "send", conversationId, text, messageId, interrupt });
const rollCheck = () =>
  admittedRequest<{ busy: boolean; reason?: string }>(d.socketPath, '{"capybara":"roll-check"}');

describe("daemon", () => {
  it("detect lists the three kinds", async () => {
    const r = (await admittedRequest(d.socketPath, { op: "detect" })) as Extract<
      AgentReply,
      { agents: unknown }
    >;
    expect(r.agents.map((a) => a.kind)).toEqual(["claude", "codex", "agy"]);
    const u = (await admittedRequest(d.socketPath, { op: "usage", kind: "codex" })) as Extract<
      AgentReply,
      { usage: unknown }
    >;
    expect("windows" in u.usage && u.usage.windows.map((w) => w.id)).toEqual(["5h", "weekly"]);
  });

  it("a background detect or usage answers at once and emits its result as a device body", async () => {
    expect(await admittedRequest(d.socketPath, { op: "detect", background: true })).toEqual({
      ok: true,
    });
    const detected = (await d.events.next((b) => "detect" in b)) as unknown as {
      detect: { kind: string }[];
      id: number;
    };
    expect(detected.detect.map((a) => a.kind)).toEqual(["claude", "codex", "agy"]);
    expect(typeof detected.id).toBe("number");
    expect(
      await admittedRequest(d.socketPath, { op: "usage", kind: "codex", background: true }),
    ).toEqual({ ok: true });
    const usage = (await d.events.next((b) => "usage" in b)) as unknown as {
      usage: { kind: string; report: { windows: unknown[] } };
    };
    expect(usage.usage.kind).toBe("codex");
    expect(usage.usage.report.windows).toHaveLength(2);
  });

  it("a refusal the daemon did not report as a turn carries no reported mark", async () => {
    const r = await send("c-never-started", "hi", "c-never-started-m1");
    expect(r).toMatchObject({ ok: false });
    expect("reported" in r).toBe(false);
  });

  it("start and send with the fake driver emit message, activity and turn events in order", async () => {
    expect(await start("c-order", "hello")).toEqual({ ok: true });
    await d.events.next(turnEnded("c-order"));
    expect(eventTypes(d.events, "c-order")).toEqual([
      "external_activity",
      "external_activity",
      "external_message",
      "external_turn",
    ]);
    const states = d.events.bodies
      .filter((b) => b.conversationId === "c-order" && b.state !== undefined)
      .map((b) => b.state);
    expect(states).toEqual(["running", "idle"]);
    expect(registry.drivers.at(-1)?.cwd).toBe(process.cwd());

    const before = d.events.bodies.length;
    expect(await send("c-order", "again", "c-order-m2")).toEqual({ ok: true });
    await d.events.next(
      (b) =>
        b.conversationId === "c-order" &&
        b.state === "idle" &&
        d.events.bodies.indexOf(b) >= before,
    );
    const texts = d.events.bodies
      .flatMap((b) => (b.conversationId === "c-order" ? (b.events ?? []) : []))
      .filter((e) => e.type === "external_message")
      .map((e) => e.payload.text);
    expect(texts).toEqual(["echo: hello", "echo: again"]);
    // a retried message id does nothing
    expect(await send("c-order", "again", "c-order-m2")).toEqual({ ok: true });
    expect(registry.drivers.at(-1)?.sent).toEqual(["hello", "again"]);
  });

  it("free mode runs in the assigned workspace", async () => {
    await start("c-free", "hi", null);
    await d.events.next(turnEnded("c-free"));
    expect(registry.drivers.at(-1)?.cwd).toBe(join(d.stateDir, ".capybara/workspace/device"));
  });

  it("two sessions never mix events", async () => {
    await Promise.all([start("c-a", "from a"), start("c-b", "from b")]);
    await Promise.all([d.events.next(turnEnded("c-a")), d.events.next(turnEnded("c-b"))]);
    const messages = (id: string) =>
      d.events.bodies
        .filter((b) => b.conversationId === id)
        .flatMap((b) => b.events ?? [])
        .filter((e) => e.type === "external_message")
        .map((e) => e.payload.text);
    expect(messages("c-a")).toEqual(["echo: from a"]);
    expect(messages("c-b")).toEqual(["echo: from b"]);
  });

  it("long text is split and long output trimmed within the limits", async () => {
    const size = EXTERNAL_EVENT_LIMITS.textBytes * 2 + 100;
    await start("c-long", `long:${size}`);
    await d.events.next(turnEnded("c-long"));
    await start("c-out", "output:200000");
    await d.events.next(turnEnded("c-out"));
    const bodies = d.events.bodies.filter((b) => b.conversationId === "c-long");
    const messages = bodies
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_message");
    expect(messages.map((e) => e.payload.messageId)).toEqual([
      "fake-c-long-t1-m",
      "fake-c-long-t1-m-1",
      "fake-c-long-t1-m-2",
    ]);
    expect(messages.map((e) => e.payload.text).join("")).toBe("y".repeat(size));
    const out = d.events.bodies
      .filter((b) => b.conversationId === "c-out")
      .flatMap((b) => b.events ?? [])
      .find((e) => e.type === "external_activity" && e.payload.detail !== undefined);
    const detail = String(out?.payload.detail);
    expect(new TextEncoder().encode(detail).length).toBeLessThanOrEqual(
      EXTERNAL_EVENT_LIMITS.textBytes,
    );
    expect(detail).toMatch(/… \(\d+ more characters on the device\)$/);
    // every frame passes the SDK's own checks
    const all: Body[] = d.events.bodies.filter((b) => b.events !== undefined);
    for (const b of all) {
      expect(() => parseExternalEvents(b.events)).not.toThrow();
      for (const e of b.events ?? []) {
        for (const k of ["messageId", "activityId", "requestId"])
          if (typeof e.payload[k] === "string") expect(e.payload[k]).toMatch(EXTERNAL_EVENT_ID_RE);
      }
    }
  });

  it("a permission request waits for the answer", async () => {
    await start("c-ask", "ask me");
    const req = await d.events.next((b) => b.conversationId === "c-ask" && b.state === "waiting");
    expect(req.state).toBe("waiting");
    const requestId = d.events.bodies
      .flatMap((b) => (b.conversationId === "c-ask" ? (b.events ?? []) : []))
      .find((e) => e.type === "external_request")?.payload.requestId as string;
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-ask",
        requestId,
        optionId: "deny",
      }),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("c-ask"));
    expect(eventTypes(d.events, "c-ask").at(-1)).toBe("external_turn");
  });

  it("the roll check is busy while a turn runs", async () => {
    expect(await rollCheck()).toEqual({ busy: false });
    await start("c-busy", "hold this");
    expect(await rollCheck()).toMatchObject({
      busy: true,
      reason: expect.stringMatching(/running/),
    });
    registry.release();
    await d.events.next(turnEnded("c-busy"));
    expect(await rollCheck()).toEqual({ busy: false });
  });

  it("the conversation-deleted notice removes the session directory", async () => {
    await start("c-del", "bye");
    await d.events.next(turnEnded("c-del"));
    const sessions = join(d.stateDir, "sessions");
    expect(readdirSync(sessions)).toContain(Buffer.from("c-del").toString("base64url"));
    const reply = await admittedRequest(
      d.socketPath,
      new TextDecoder().decode(encodeConversationDeleted("c-del")),
    );
    expect(reply).toEqual({ ok: true });
    expect(existsSync(join(sessions, Buffer.from("c-del").toString("base64url")))).toBe(false);
    // handling it twice is harmless, and a later send finds no session
    expect(
      await admittedRequest(
        d.socketPath,
        new TextDecoder().decode(encodeConversationDeleted("c-del")),
      ),
    ).toEqual({ ok: true });
    expect(await send("c-del", "x", "c-del-m9")).toMatchObject({ ok: false });
  });

  it("a start that failed is not reported ok on retry", async () => {
    registry.failNextStart = true;
    // the daemon reported the failure as a turn itself: the reply says so
    expect(await start("c-fail", "first")).toEqual({
      ok: false,
      error: "The fake agent could not start.",
      reported: true,
    });
    expect(
      existsSync(join(d.stateDir, "sessions", Buffer.from("c-fail").toString("base64url"))),
    ).toBe(false);
    expect(await start("c-fail", "first")).toEqual({ ok: true });
    await d.events.next(
      (b) =>
        b.conversationId === "c-fail" &&
        (b.events ?? []).some((e) => e.type === "external_message"),
    );
    const texts = d.events.bodies
      .filter((b) => b.conversationId === "c-fail")
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_message")
      .map((e) => e.payload.text);
    expect(texts).toEqual(["echo: first"]);
  });

  it("rejects malformed requests", async () => {
    expect(await admittedRequest(d.socketPath, { op: "start" })).toMatchObject({ ok: false });
    expect(await admittedRequest(d.socketPath, { op: "nope" })).toMatchObject({ ok: false });
    expect(await admittedRequest(d.socketPath, "not json")).toMatchObject({ ok: false });
  });
});

describe("daemon: live text, stale answers and lost replies", () => {
  const requestOf = (conversationId: string) =>
    d.events.bodies
      .flatMap((b) => (b.conversationId === conversationId ? (b.events ?? []) : []))
      .filter((e) => e.type === "external_request")
      .at(-1)?.payload.requestId as string;
  const closesOf = (conversationId: string) =>
    d.events.bodies
      .flatMap((b) => (b.conversationId === conversationId ? (b.events ?? []) : []))
      .filter((e) => e.type === "external_request_closed")
      .map((e) => e.payload);
  const statesOf = (conversationId: string) =>
    d.events.bodies
      .filter((b) => b.conversationId === conversationId && b.state !== undefined)
      .map((b) => b.state);

  it("a 1000-chunk stream sends a bounded number of live frames and persists none", async () => {
    const began = Date.now();
    expect(await start("c-stream", "stream:1000:1")).toEqual({ ok: true });
    await d.events.next(turnEnded("c-stream"));
    const elapsed = Date.now() - began;
    const deltas = d.events.bodies.filter(
      (b) => b.conversationId === "c-stream" && b.delta !== undefined,
    );
    // at most one per interval of the message (plus the first), never one per chunk
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.length).toBeLessThanOrEqual(Math.ceil(elapsed / DELTA_INTERVAL_MS) + 1);
    expect(deltas.length).toBeLessThan(50);
    // each carries the text so far, and none comes after the whole message
    const last = d.events.bodies.findLastIndex(
      (b) => b.conversationId === "c-stream" && b.delta !== undefined,
    );
    const message = d.events.bodies.findIndex(
      (b) =>
        b.conversationId === "c-stream" &&
        (b.events ?? []).some((e) => e.type === "external_message"),
    );
    expect(last).toBeLessThan(message);
    expect(eventTypes(d.events, "c-stream").slice(-2)).toEqual([
      "external_message",
      "external_turn",
    ]);
    // nothing of the partial text reached the durable outbox
    const outbox = readFileSync(join(d.stateDir, "outbox.jsonl"), "utf8");
    expect(outbox).not.toContain('"delta"');
  });

  it("an answer after a stop is refused as closed and leaves the state idle", async () => {
    await start("c-stale", "ask first");
    await d.events.next((b) => b.conversationId === "c-stale" && b.state === "waiting");
    const requestId = requestOf("c-stale");
    expect(await admittedRequest(d.socketPath, { op: "stop", conversationId: "c-stale" })).toEqual({
      ok: true,
    });
    await d.events.next(turnEnded("c-stale"));
    // the stop closed the open request as cancelled
    await d.events.next(
      (b) =>
        b.conversationId === "c-stale" &&
        (b.events ?? []).some((e) => e.type === "external_request_closed"),
    );
    expect(closesOf("c-stale")).toEqual([{ requestId, reason: "cancelled" }]);
    const before = statesOf("c-stale");
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-stale",
        requestId,
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false, code: "tree_gone" });
    // a later message still goes through, and the stale answer wrote no state
    expect(await send("c-stale", "after", "c-stale-m2")).toEqual({ ok: true });
    await d.events.next(
      (b) =>
        b.conversationId === "c-stale" &&
        (b.events ?? []).some((e) => e.payload.text === "echo: after"),
    );
    const after = statesOf("c-stale").slice(before.length);
    expect(after[0]).toBe("running");
    expect(before.at(-1)).toBe("idle");
  });

  it("an interrupt closes the open request as superseded, and a late answer changes nothing", async () => {
    await start("c-int", "ask first");
    await d.events.next((b) => b.conversationId === "c-int" && b.state === "waiting");
    const requestId = requestOf("c-int");
    expect(await send("c-int", "instead", "c-int-m2", true)).toEqual({ ok: true });
    await d.events.next(
      (b) =>
        b.conversationId === "c-int" &&
        (b.events ?? []).some((e) => e.payload.text === "echo: instead"),
    );
    await d.events.next(turnEnded("c-int"));
    expect(closesOf("c-int")).toEqual([{ requestId, reason: "superseded" }]);
    const states = statesOf("c-int").length;
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-int",
        requestId,
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false, code: "request_closed" });
    expect(statesOf("c-int")).toHaveLength(states);
    // an answered request is not closed again
    expect(closesOf("c-int")).toHaveLength(1);
  });

  it("an interrupted turn ending late closes only its own requests, never the new turn's", async () => {
    await start("c-late", "ask-slow-end first");
    await d.events.next((b) => b.conversationId === "c-late" && b.state === "waiting");
    const oldRequest = requestOf("c-late");
    // the interrupting message's turn raises its own request before the old turn's end arrives
    expect(await send("c-late", "ask second", "c-late-m2", true)).toEqual({ ok: true });
    await d.events.next(
      (b) =>
        b.conversationId === "c-late" &&
        (b.events ?? []).some(
          (e) => e.type === "external_request" && e.payload.requestId !== oldRequest,
        ),
    );
    const newRequest = requestOf("c-late");
    expect(newRequest).not.toBe(oldRequest);
    registry.release();
    await d.events.next(
      (b) =>
        b.conversationId === "c-late" &&
        (b.events ?? []).some((e) => e.payload.text === "answered: interrupted"),
    );
    await d.events.next(
      (b) =>
        b.conversationId === "c-late" && (b.events ?? []).some((e) => e.type === "external_turn"),
    );
    const events = () =>
      d.events.bodies.filter((b) => b.conversationId === "c-late").flatMap((b) => b.events ?? []);
    const treeId = events().find((e) => e.type === "external_request")?.payload.treeId;
    expect(treeId).toEqual(expect.any(String));
    const turns = () =>
      events()
        .filter((e) => e.type === "external_turn")
        .map((e) => e.payload);
    expect(turns()).toEqual([{ state: "ended", treeId, turnId: "c-late-m1" }]);
    // only the old request was closed (superseded by the interrupt); the new one is answerable
    expect(closesOf("c-late")).toEqual([{ requestId: oldRequest, reason: "superseded" }]);
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-late",
        requestId: newRequest,
        optionId: "deny",
      }),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("c-late"));
    expect(turns()).toEqual([
      { state: "ended", treeId, turnId: "c-late-m1" },
      { state: "ended", treeId, turnId: "c-late-m2" },
    ]);
    expect(closesOf("c-late")).toHaveLength(1);
  });

  it("an answered request is never closed", async () => {
    await start("c-ans", "ask once");
    await d.events.next((b) => b.conversationId === "c-ans" && b.state === "waiting");
    const requestId = requestOf("c-ans");
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-ans",
        requestId,
        optionId: "deny",
      }),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("c-ans"));
    expect(closesOf("c-ans")).toEqual([]);
  });

  it("an answer to a request that was answered already is refused as closed", async () => {
    await start("c-twice", "ask twice");
    await d.events.next((b) => b.conversationId === "c-twice" && b.state === "waiting");
    const requestId = requestOf("c-twice");
    const answer = () =>
      admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-twice",
        requestId,
        optionId: "deny",
      });
    expect(await answer()).toEqual({ ok: true });
    await d.events.next(turnEnded("c-twice"));
    expect(await answer()).toMatchObject({ ok: false, code: "request_closed" });
  });

  it("a second launch cannot be used as a turn", async () => {
    expect(await start("c-lost", "first")).toEqual({ ok: true });
    await d.events.next(turnEnded("c-lost"));
    // the plugin never learned the start was taken: it starts again with the next message
    const again = await admittedRequest(d.socketPath, {
      op: "start",
      conversationId: "c-lost",
      kind: "claude",
      cwd: process.cwd(),
      text: "second",
      messageId: "c-lost-m2",
    });
    expect(again).toMatchObject({ ok: false });
    expect(registry.drivers.at(-1)?.sent).toEqual(["first"]);
  });

  it("a concurrent duplicate joins the launch but another launch is refused", async () => {
    let open: () => void = () => undefined;
    registry.startGate = new Promise<void>((r) => {
      open = r;
    });
    const startOf = (text: string, messageId: string) =>
      admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "c-race",
        kind: "claude",
        cwd: process.cwd(),
        text,
        messageId,
      });
    const first = startOf("first", "c-race-m1");
    // the same start retried joins it; the next message waits for it
    const retry = startOf("first", "c-race-m1");
    const second = startOf("second", "c-race-m2");
    open();
    registry.startGate = undefined;
    expect(await Promise.all([first, retry, second])).toMatchObject([
      { ok: true },
      { ok: true },
      { ok: false },
    ]);
    expect(registry.drivers.at(-1)?.sent).toEqual(["first"]);
  });

  it("deleting a conversation that has no session is no error", async () => {
    expect(await admittedRequest(d.socketPath, { op: "delete", conversationId: "c-none" })).toEqual(
      {
        ok: true,
      },
    );
  });
});

it.each([true, false])(
  "coalesces manual scans separately from older startup inventory (background %s)",
  async (background) => {
    const local = new FakeRegistry();
    const service = await startTestDaemon({ registry: local });
    const stale = [{ ...fakeDetection("codex"), loggedIn: false, models: [] }];
    const fresh = [fakeDetection("codex")];
    let finishStartup!: () => void;
    let finishScan!: () => void;
    const startup = new Promise<void>((resolve) => {
      finishStartup = resolve;
    });
    const scan = new Promise<void>((resolve) => {
      finishScan = resolve;
    });
    const detect = vi
      .spyOn(local, "detect")
      .mockImplementationOnce(async () => {
        await startup;
        return stale;
      })
      .mockImplementation(async () => {
        await scan;
        return fresh;
      });
    try {
      service.daemon.detectInBackground();
      service.daemon.detectInBackground();
      if (background) {
        const manual = { op: "detect", background: true };
        expect(await admittedRequest(service.socketPath, manual)).toEqual({ ok: true });
        expect(await admittedRequest(service.socketPath, manual)).toEqual({ ok: true });
        expect(detect).toHaveBeenCalledTimes(2);
      }
      const scans = Promise.all(
        [1, 2].map(() => admittedRequest(service.socketPath, { op: "detect" })),
      );
      await admittedRequest(service.socketPath, { op: "usage", kind: "codex" });
      finishScan();
      expect(await scans).toEqual([1, 2].map(() => ({ ok: true, agents: fresh })));
      finishStartup();
      await vi.waitFor(() =>
        expect(service.events.bodies.filter((b) => "detect" in b)).toMatchObject([
          { detect: fresh },
        ]),
      );
      expect(detect).toHaveBeenCalledTimes(2);
    } finally {
      finishScan();
      finishStartup();
      await service.stop();
      removeDir(service.stateDir);
    }
  },
);

it.each([false, true])(
  "queues quota for the latest requested inventory only (third scan %s)",
  async (third) => {
    const local = new FakeRegistry();
    const service = await startTestDaemon({ registry: local });
    const quota = () =>
      admittedRequest(service.socketPath, { op: "usage", kind: "codex", background: true });
    const scan = () => admittedRequest(service.socketPath, { op: "detect" });
    const first = "2026-01-01T00:00:00.000Z";
    const second = "2026-01-02T00:00:00.000Z";
    const latest = third ? "2026-01-03T00:00:00.000Z" : second;
    vi.spyOn(local, "detect")
      .mockResolvedValueOnce([{ ...fakeDetection("codex"), checkedAt: first }])
      .mockResolvedValueOnce([{ ...fakeDetection("codex"), checkedAt: second }])
      .mockResolvedValue([{ ...fakeDetection("codex"), checkedAt: latest }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const usage = vi
      .spyOn(local, "usage")
      .mockImplementationOnce(async () => {
        await gate;
        return { unsupported: true, reason: "old" };
      })
      .mockRejectedValueOnce(Error("private"));
    try {
      expect(await quota()).toMatchObject({ ok: false });
      expect(usage).not.toHaveBeenCalled();
      await scan();
      expect(await quota()).toEqual({ ok: true });
      expect(await quota()).toEqual({ ok: true });
      expect(usage).toHaveBeenCalledTimes(1);
      await scan();
      expect(await quota()).toEqual({ ok: true });
      if (third) {
        expect(await quota()).toEqual({ ok: true });
        await scan();
        expect(await quota()).toEqual({ ok: true });
      }
      expect(usage).toHaveBeenCalledTimes(1);
      const started = Date.now();
      release();
      const event = await service.events.next((b) => "usage" in b);
      expect(event).toMatchObject({
        usage: {
          kind: "codex",
          inventoryAt: latest,
          startedAt: expect.any(String),
          report: { unsupported: true },
        },
      });
      const { startedAt } = (event as unknown as { usage: { startedAt: string } }).usage;
      expect(new Date(startedAt).toISOString()).toBe(startedAt);
      expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(started);
      expect(JSON.stringify(event)).not.toContain("private");
      expect(usage).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await service.stop();
      removeDir(service.stateDir);
    }
  },
);
