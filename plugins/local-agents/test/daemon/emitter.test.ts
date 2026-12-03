import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter, type EventEmitterOptions } from "../../daemon/events.js";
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

describe("event outbox", () => {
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
