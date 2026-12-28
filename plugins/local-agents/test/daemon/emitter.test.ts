import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTERNAL_EVENT_LIMITS, parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  EventEmitter,
  type EventEmitterOptions,
  LIVE_FRAMES_PER_SECOND,
  toExternalEvents,
} from "../../daemon/events.js";
import { removeDir, startEventSink } from "./helpers.js";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "cle-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

const st = (conversationId: string, state: "running" | "idle" | "waiting" = "running") => ({
  conversationId,
  state,
});
const ids = (bodies: { conversationId: string }[]) => bodies.map((b) => b.conversationId);

function emitter(d: string, socketPath: string, extra: Partial<EventEmitterOptions> = {}) {
  return new EventEmitter({
    socketPath,
    outboxFile: join(d, "outbox.jsonl"),
    retryMs: 10,
    log: () => undefined,
    ...extra,
  });
}

type Numbered = { conversationId: string; id?: number; epoch?: string };

describe("terminal context", () => {
  const binding = { treeId: "tree", turnId: "message" };
  const pair = { used: 310, total: 9500 };
  const ended = { type: "turn", state: "ended" } as const;

  it("keeps only own counts on the admitted successful terminal", () => {
    for (const used of [0, 310, 10000]) {
      const contextWindow = { used, total: 9500, raw: "private" };
      expect(toExternalEvents({ ...ended, contextWindow }, binding)).toEqual([
        {
          type: "external_turn",
          payload: { ...binding, state: "ended", contextWindow: { used, total: 9500 } },
        },
      ]);
    }
    expect(() => toExternalEvents({ ...ended, contextWindow: pair })).toThrow(
      "Missing turn binding",
    );
    expect(() =>
      toExternalEvents({ ...ended, contextWindow: pair }, { ...binding, turnId: "bad id" }),
    ).toThrow();
    expect(
      toExternalEvents({ ...ended, contextWindow: pair }, { treeId: "tree" } as typeof binding),
    ).toEqual([{ type: "external_turn", payload: { treeId: "tree", state: "ended" } }]);
  });

  it("drops invalid, inherited, cancelled and failed readings without changing settlement", () => {
    const bare = toExternalEvents(ended, binding);
    for (const contextWindow of [
      null,
      {},
      { used: "0", total: 9 },
      { ...pair, used: -1 },
      { ...pair, total: 0 },
      { ...pair, total: 1.2 },
      { ...pair, used: Number.MAX_SAFE_INTEGER + 1 },
      Object.create(pair),
      {
        ...pair,
        get total() {
          throw Error("not data");
        },
      },
    ]) {
      expect(toExternalEvents({ ...ended, contextWindow }, binding)).toEqual(bare);
    }
    expect(
      toExternalEvents(Object.assign(Object.create({ contextWindow: pair }), ended), binding),
    ).toEqual(bare);
    expect(toExternalEvents({ ...ended, cancelled: true, contextWindow: pair }, binding)).toEqual(
      bare,
    );
    const failure = { ...ended, state: "failed", code: "process_exited" } as const;
    expect(toExternalEvents({ ...failure, contextWindow: pair }, binding)).toEqual(
      toExternalEvents(failure, binding),
    );
  });

  it("replays the original pair only on its own terminal across a split offline batch", async () => {
    const d = dir();
    const offline = emitter(d, join(d, "offline.sock"));
    const older = toExternalEvents(ended, { ...binding, turnId: "older" });
    const messages = toExternalEvents({
      type: "message",
      messageId: "long",
      text: "x".repeat(EXTERNAL_EVENT_LIMITS.callBytes),
    });
    const contextWindow = { ...pair, privateData: "never stored" };
    const latest = toExternalEvents({ ...ended, contextWindow }, binding);
    await offline.init(true);
    await offline.emitEvents("c", [...older, ...messages, ...latest]);
    await offline.emit(st("c", "idle"));
    await offline.close();
    expect(readFileSync(join(d, "outbox.jsonl"), "utf8")).not.toContain("never stored");
    const sink = await startEventSink(d);
    const online = emitter(d, sink.socketPath);
    try {
      await online.init();
      await sink.next((b) => b.state === "idle");
      const batches = sink.bodies.flatMap((b) => (b.events ? [parseExternalEvents(b.events)] : []));
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.flat().filter((e) => e.type === "external_turn")).toEqual([
        ...older,
        { type: "external_turn", payload: { ...binding, state: "ended", contextWindow: pair } },
      ]);
    } finally {
      await online.close();
      await sink.close();
    }
  });
});

describe("event outbox", () => {
  it("replays the request purpose without changing the bound answer", async () => {
    const d = dir();
    const events = toExternalEvents(
      {
        type: "request",
        requestId: "r1",
        purpose: "question",
        title: "Choose a color",
        options: [{ id: "o1", decision: "choice", label: { en: "Blue", zh: "蓝色" } }],
      },
      { treeId: "tree", turnId: "turn" },
    );
    const offline = emitter(d, join(d, "offline.sock"));
    await offline.init();
    await offline.emit({ conversationId: "c1", events });
    await offline.close();
    const sink = await startEventSink(d);
    const online = emitter(d, sink.socketPath);
    try {
      await online.init();
      const body = await sink.next((b) => b.conversationId === "c1");
      expect(parseExternalEvents(body.events)).toEqual(events);
      expect(body.events?.[0]?.payload).toMatchObject({
        purpose: "question",
        requestId: "r1",
        treeId: "tree",
        turnId: "turn",
        options: [{ id: "o1", answer: { decision: "choice" } }],
      });
    } finally {
      await online.close();
      await sink.close();
    }
  });

  it("keeps one epoch across restarts with growing ids, and a new state directory gets a new epoch", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    const a = emitter(d, sink.socketPath);
    await a.init();
    await a.emit(st("e1"));
    await sink.next((b) => b.conversationId === "e1");
    await a.close();
    const b = emitter(d, sink.socketPath);
    await b.init();
    await b.emit(st("e2"));
    await sink.next((x) => x.conversationId === "e2");
    await b.close();
    const [first, second] = sink.bodies as Numbered[];
    expect(first?.epoch).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(second?.epoch).toBe(first?.epoch);
    expect((second?.id ?? 0) > (first?.id ?? 0)).toBe(true);

    // a wiped state directory: the ids start again, under a new epoch
    const fresh = dir();
    const c = emitter(fresh, sink.socketPath);
    await c.init();
    await c.emit(st("e3"));
    const third = (await sink.next((x) => x.conversationId === "e3")) as Numbered;
    expect(third.id).toBe(1);
    expect(third.epoch).not.toBe(first?.epoch);
    await c.close();
    await sink.close();
  });

  it("writes the cursor whole, and an unreadable cursor starts a new epoch so ids never go back within one", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    const a = emitter(d, sink.socketPath, { outboxMax: 1 });
    await a.init();
    for (const c of ["t1", "t2", "t3"]) await a.emit(st(c));
    await sink.next((b) => b.conversationId === "t3");
    await a.close();
    expect(readFileSync(join(d, "outbox.jsonl.cursor"), "utf8")).toBe("3");
    const before = sink.bodies.at(-1) as Numbered;

    // a torn cursor (as a non-atomic write could leave) after the outbox was compacted empty
    writeFileSync(join(d, "outbox.jsonl.cursor"), "");
    writeFileSync(join(d, "outbox.jsonl"), "");
    const b = emitter(d, sink.socketPath);
    await b.init();
    await b.emit(st("t4"));
    const after = (await sink.next((x) => x.conversationId === "t4")) as Numbered;
    // within an epoch ids only grow: a restarted numbering comes with a new epoch
    expect(after.epoch === before.epoch ? (after.id ?? 0) > (before.id ?? 0) : true).toBe(true);
    expect(after.epoch).not.toBe(before.epoch);
    await b.close();
    await sink.close();
  });

  it("the cap dropping the body being written never loses another one", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const e = emitter(d, sink.socketPath, {
      outboxMax: 2,
      // the first body waits right before it is written
      beforeWrite: async () => {
        if (first) {
          first = false;
          await gate;
        }
      },
    });
    await e.init();
    await e.emit(st("b1"));
    await e.emit(st("b2"));
    await e.emit(st("b3")); // over the cap: drops b1 (being written) from the queue
    await e.emit(st("b4"));
    release();
    await sink.next((b) => b.conversationId === "b4");
    expect(ids(sink.bodies)).toEqual(["b1", "b3", "b4"]);
    await e.close();
    await sink.close();
  });

  it("a restart resends only what was not delivered", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    const a = emitter(d, sink.socketPath);
    await a.init();
    for (const c of ["d1", "d2", "d3"]) await a.emit(st(c));
    await sink.next((b) => b.conversationId === "d3");
    await a.close();
    await sink.close();

    // the device is away: two more are queued, then the process restarts
    const away = emitter(d, join(d, "nobody.sock"));
    await away.init();
    await away.emit(st("d4"));
    await away.emit(st("d5"));
    await away.close(10);

    const sink2 = await startEventSink(d);
    const b = emitter(d, sink2.socketPath);
    await b.init();
    await sink2.next((x) => x.conversationId === "d5");
    expect(ids(sink2.bodies)).toEqual(["d4", "d5"]);
    // the numbers continue across the restart
    expect(sink2.bodies.map((x) => (x as { id?: number }).id)).toEqual([4, 5]);
    await b.close();
    await sink2.close();
  });

  it("deltas are live hints: not replayed after a restart, not in the file", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    const a = emitter(d, sink.socketPath);
    await a.init();
    await a.emit(st("x1"));
    await sink.next((b) => b.conversationId === "x1");
    await a.emit({ conversationId: "x1", delta: { messageId: "m", text: "partial" } });
    await a.close();
    await sink.close();
    expect(readFileSync(join(d, "outbox.jsonl"), "utf8")).not.toContain("partial");

    // an unreachable device: a delta is dropped, then a restart finds nothing to replay
    const away = emitter(d, join(d, "nobody.sock"));
    await away.init();
    await away.emit({ conversationId: "x1", delta: { messageId: "m", text: "lost" } });
    await away.emit(st("x2"));
    await away.close(10);
    const sink2 = await startEventSink(d);
    const b = emitter(d, sink2.socketPath);
    await b.init();
    await sink2.next((x) => x.conversationId === "x2");
    expect(sink2.bodies.some((x) => x.delta !== undefined)).toBe(false);
    await b.close();
    await sink2.close();
  });

  it("live frames go out only while nothing durable waits, within the daemon-wide budget", async () => {
    const d = dir();
    const sink = await startEventSink(d);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let hold = false;
    const e = emitter(d, sink.socketPath, {
      beforeWrite: async () => {
        if (hold) await held;
      },
    });
    await e.init();
    await e.emit(st("l1"));
    await sink.next((b) => b.conversationId === "l1");
    const live = (n: number) => ({
      conversationId: "l1",
      delta: { messageId: "m", text: `t${n}` },
    });
    // a durable body is on its way: live text waits for nothing and is dropped
    hold = true;
    const queued = e.emit(st("l2"));
    await queued;
    expect(e.emitLive(live(0))).toBe(false);
    hold = false;
    release();
    await sink.next((b) => b.conversationId === "l2");
    // a burst: only the budget's worth goes out
    let sent = 0;
    for (let i = 1; i <= LIVE_FRAMES_PER_SECOND * 3; i++) if (e.emitLive(live(i))) sent += 1;
    expect(sent).toBeLessThanOrEqual(LIVE_FRAMES_PER_SECOND);
    expect(sent).toBeGreaterThan(0);
    await e.close();
    await sink.close();
  });

  it("the cap applies when the outbox is reloaded, and the file shrinks", async () => {
    const d = dir();
    const lines = [1, 2, 3, 4, 5].map((n) =>
      JSON.stringify({ n, body: { conversationId: `r${n}`, state: "idle", id: n } }),
    );
    writeFileSync(join(d, "outbox.jsonl"), `${lines.join("\n")}\n`);
    const sink = await startEventSink(d);
    const logs: string[] = [];
    const e = emitter(d, sink.socketPath, { outboxMax: 2, log: (m) => logs.push(m) });
    await e.init();
    await sink.next((b) => b.conversationId === "r5");
    expect(ids(sink.bodies)).toEqual(["r4", "r5"]);
    expect(logs.filter((m) => m.includes("full"))).toHaveLength(1);
    await e.close();
    expect(readFileSync(join(d, "outbox.jsonl"), "utf8")).toBe("");
    expect(readFileSync(join(d, "outbox.jsonl.cursor"), "utf8")).toBe("5");
    await sink.close();
  });
});
