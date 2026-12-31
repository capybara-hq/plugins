import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  decodeLocalSessionReadReplyFrame,
  encodeLocalSessionReadRequestFrame,
  type LocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachSessionReadPipe, type ReadSnapshot } from "../../daemon/session-read-pipe.js";

const launch = {
  placementId: randomUUID(),
  launchId: randomUUID(),
  digest: `sha256:${"a".repeat(64)}`,
};
const ready = { ...launch, kind: "ready", readConnectionId: randomUUID() } as const;
const revision = randomUUID();
const observation = { state: "reported", source: "codex", controls: ["goal.read"] };
function read() {
  return {
    ...launch,
    readConnectionId: ready.readConnectionId,
    kind: "read",
    requestId: randomUUID(),
    treeId: randomUUID(),
    turnId: null,
    method: "readLocalCommands",
    orgId: "org",
    accountId: "person",
    deviceId: "device",
    conversationId: "chat",
    agent: "codex",
    mode: "read-only",
    modeDigest: "b".repeat(64),
    root: "~/demo",
    cwd: "~/demo",
    model: null,
    effort: null,
    expiresAt: Date.now() + 30000,
    remainingMs: 5000,
  } as const satisfies LocalSessionReadRequest;
}
function frame(value: unknown) {
  const bytes = encodeLocalSessionReadRequestFrame(value, cap);
  if (!bytes) throw Error("Invalid fixture");
  return Buffer.from(bytes);
}
const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});
function setup() {
  const socket = new Socket();
  const replies: unknown[] = [];
  const write = vi.spyOn(socket, "write").mockImplementation((chunk) => {
    replies.push(decodeLocalSessionReadReplyFrame(chunk as Uint8Array, cap));
    return true;
  });
  const current = vi.fn(() => true);
  const sample = vi.fn(
    async (
      _r: LocalSessionReadRequest,
      _signal: AbortSignal,
      _remaining: () => number,
    ): Promise<ReadSnapshot | undefined> => ({ revision, observation, current }),
  );
  const pipe = attachSessionReadPipe(socket, launch.placementId, sample);
  cleanup.push(pipe.close);
  const data = (bytes: Buffer) => socket.emit("data", bytes);
  const send = (value: unknown) => data(frame(value));
  return { socket, write, current, sample, pipe, data, send, replies };
}
it("echoes a split handshake, reads once and checks the original revision without another sample", async () => {
  const f = setup();
  const r = read();
  f.data(frame(ready).subarray(0, 2));
  expect(f.replies).toEqual([]);
  f.data(Buffer.concat([frame(ready).subarray(2), frame(r)]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.replies).toEqual([
    ready,
    expect.objectContaining({ kind: "result", requestId: r.requestId, revision, observation }),
  ]);
  f.send({ ...r, kind: "check", revision });
  expect(f.replies.at(-1)).toMatchObject({ kind: "checked", current: true, revision });
  f.send({ ...r, kind: "check", revision });
  expect(f.replies).toHaveLength(3);
  expect(f.sample).toHaveBeenCalledOnce();
});
it.each(["header", "before ready", "placement", "launch", "duplicate", "framing", "congestion"])(
  "retires only this lane on %s",
  (mode) => {
    const f = setup();
    if (mode === "header") f.data(Buffer.alloc(4));
    if (mode === "before ready") f.send(read());
    if (mode === "placement") f.send({ ...ready, placementId: randomUUID() });
    if (mode === "launch") {
      f.send(ready);
      f.send({ ...ready, launchId: randomUUID(), readConnectionId: randomUUID() });
    }
    if (mode === "duplicate") {
      f.send(ready);
      f.send(ready);
    }
    if (mode === "framing") f.data(Buffer.from([0, 0, 0, 1, 255]));
    if (mode === "congestion") {
      f.write.mockReturnValueOnce(false);
      f.send(ready);
    }
    expect(f.socket.destroyed).toBe(true);
    expect(f.sample).not.toHaveBeenCalled();
  },
);
it("bounds pending work by tree and launch and cancels every old read on reconnect", async () => {
  const f = setup();
  f.send(ready);
  const r = read();
  f.send(r);
  f.send({ ...r, requestId: randomUUID() });
  f.send({ ...read(), requestId: r.requestId });
  for (let i = 0; i < 4; i++) f.send(read());
  expect(f.sample).toHaveBeenCalledTimes(4);
  const next = { ...ready, readConnectionId: randomUUID() };
  f.send(next);
  expect(f.sample.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  const busy = expect.objectContaining({
    revision: null,
    observation: { state: "unavailable", reason: "stale" },
  });
  expect(f.replies).toEqual([ready, busy, busy, next]);
  f.send({ ...read(), readConnectionId: next.readConnectionId });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.replies).toHaveLength(5);
});
it.each(["driver", "connection", "timeout", "source", "close", "exception"])(
  "withholds delayed results after %s",
  async (mode) => {
    const f = setup();
    f.send(ready);
    if (mode === "source")
      f.sample.mockResolvedValueOnce({
        revision,
        current: f.current,
        observation: { state: "reported", source: "claude", commands: [] },
      });
    if (mode === "exception") f.sample.mockRejectedValueOnce(Error("private"));
    f.send(read());
    if (mode === "driver") f.current.mockReturnValue(false);
    if (mode === "connection") f.socket.emit("end");
    if (mode === "timeout") vi.advanceTimersByTime(5001);
    if (mode === "close") f.pipe.close();
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "exception")
      expect(f.replies).toEqual([
        ready,
        expect.objectContaining({
          revision: null,
          observation: { state: "unavailable", reason: "stale" },
        }),
      ]);
    else expect(f.replies).toEqual([ready]);
  },
);
it("charges fragment time and never extends a read deadline for the final check", async () => {
  const f = setup();
  f.send(ready);
  const r = { ...read(), remainingMs: 1000 };
  const bytes = frame(r);
  f.data(bytes.subarray(0, 1));
  vi.advanceTimersByTime(600);
  f.data(bytes.subarray(1));
  expect(f.sample.mock.calls[0]?.[0].remainingMs).toBeLessThanOrEqual(400);
  await vi.advanceTimersByTimeAsync(401);
  f.send({ ...r, kind: "check", remainingMs: 5000, revision });
  expect(f.replies).toHaveLength(2);
});
it("refuses another owner and reports revision loss for the matching check", async () => {
  const f = setup();
  f.send(ready);
  const r = read();
  f.send(r);
  await vi.advanceTimersByTimeAsync(0);
  f.send({ ...r, kind: "check", accountId: "other", revision });
  expect(f.replies).toHaveLength(2);
  f.current.mockReturnValue(false);
  f.send({ ...r, kind: "check", revision });
  expect(f.replies.at(-1)).toMatchObject({ kind: "checked", current: false });
});

it("absorbs an asynchronous socket error after a failed registration write", () => {
  const f = setup();
  f.write.mockReturnValueOnce(false);
  f.send(ready);
  expect(() => f.socket.emit("error", Error("EPIPE"))).not.toThrow();
});
it("does not arm another fragment timer after rejecting the preceding frame", () => {
  const f = setup();
  f.data(Buffer.concat([frame(read()), Buffer.from([0])]));
  expect(f.socket.destroyed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it("caps a split request at the original database lifetime even when wall time lags", () => {
  const f = setup();
  f.send(ready);
  const bytes = frame({ ...read(), expiresAt: Date.now() + 20 });
  const t = performance.now();
  f.data(bytes.subarray(0, 2));
  vi.advanceTimersByTime(10);
  const mono = vi.spyOn(performance, "now").mockReturnValue(t + 30);
  try {
    f.data(bytes.subarray(2));
  } finally {
    mono.mockRestore();
  }
  expect(f.sample).not.toHaveBeenCalled();
});
it("rejects overlap immediately without queuing or echoing duplicate IDs", () => {
  const f = setup();
  f.send(ready);
  const r = read();
  f.send(r);
  const busy = { ...r, requestId: randomUUID() };
  f.send(busy);
  f.send(busy);
  expect(f.sample).toHaveBeenCalledOnce();
  expect(f.replies).toEqual([
    ready,
    expect.objectContaining({
      requestId: busy.requestId,
      revision: null,
      observation: { state: "unavailable", reason: "stale" },
    }),
  ]);
});

it("reads, checks and reconnects over a private Unix socket without running another driver", async () => {
  vi.useRealTimers();
  const dir = mkdtempSync(join(tmpdir(), "rd-"));
  const path = join(dir, "s");
  const server = createServer();
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const daemon = connect(path);
  cleanup.push(() => daemon.destroy());
  const [peer] = (await accepted) as [Socket];
  cleanup.push(() => peer.destroy());
  const sample = vi.fn(async () => ({ revision, observation, current: () => true }));
  const pipe = attachSessionReadPipe(daemon, launch.placementId, sample);
  cleanup.push(pipe.close);
  async function exchange(value: unknown) {
    const bytes = frame(value);
    peer.write(bytes.subarray(0, 1));
    peer.write(bytes.subarray(1));
    let received = Buffer.alloc(0);
    while (received.length < 4 || received.length < 4 + received.readUInt32BE()) {
      const [data] = (await once(peer, "data")) as [Buffer];
      received = Buffer.concat([received, data]);
    }
    return decodeLocalSessionReadReplyFrame(received, cap);
  }
  expect(await exchange(ready)).toEqual(ready);
  const r = read();
  expect(await exchange(r)).toMatchObject({ kind: "result", revision, observation });
  expect(await exchange({ ...r, kind: "check", revision })).toMatchObject({
    kind: "checked",
    current: true,
  });
  const fresh = { ...ready, readConnectionId: randomUUID() };
  expect(await exchange(fresh)).toEqual(fresh);
  expect(sample).toHaveBeenCalledOnce();
});

it("retires a partial request without invoking the callback", () => {
  const f = setup();
  f.send(ready);
  f.data(frame(read()).subarray(0, 17));
  vi.advanceTimersByTime(5000);
  expect(f.socket.destroyed).toBe(true);
  expect(f.sample).not.toHaveBeenCalled();
});

it("contains an unavailable proof on the final check without losing another tree", async () => {
  const f = setup();
  f.send(ready);
  const a = read(),
    b = read();
  f.send(a);
  f.send(b);
  await vi.advanceTimersByTimeAsync(0);
  f.current.mockImplementationOnce(() => {
    throw Error("lost authority");
  });
  f.send({ ...a, kind: "check", revision });
  expect(f.replies.at(-1)).toMatchObject({
    kind: "checked",
    current: false,
    requestId: a.requestId,
  });
  f.send({ ...b, kind: "check", revision });
  expect(f.replies.at(-1)).toMatchObject({
    kind: "checked",
    current: true,
    requestId: b.requestId,
  });
  expect(f.socket.destroyed).toBe(false);
});
it("keeps the lane usable after a burst of coalesced reads and a full replay window", async () => {
  const f = setup();
  f.send(ready);
  const first = read();
  f.send(first);
  f.data(Buffer.concat(Array.from({ length: 63 }, () => frame(read()))));
  expect(f.socket.destroyed).toBe(false);
  expect(f.sample).toHaveBeenCalledTimes(4);
  f.send(read());
  expect(f.socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(5001);
  f.send(first);
  expect(f.sample).toHaveBeenCalledTimes(4);
  f.send(read());
  expect(f.sample).toHaveBeenCalledTimes(5);
});

it.each(["disconnect", "timeout", "changed", "missing", "same"])(
  "checks directory once and fences asynchronous results on %s",
  async (mode) => {
    const f = setup();
    const r = read();
    let finish!: (v: boolean) => void;
    const recheck = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    f.sample.mockResolvedValueOnce({ revision, current: f.current, observation, recheck });
    f.send(ready);
    f.send(r);
    await vi.advanceTimersByTimeAsync(0);
    f.send({ ...r, kind: "check", revision });
    f.send({ ...r, kind: "check", revision });
    expect(recheck).toHaveBeenCalledOnce();
    if (mode === "disconnect") f.pipe.close();
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(5001);
    if (mode === "changed") f.current.mockReturnValue(false);
    finish(mode !== "missing");
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "disconnect" || mode === "timeout") expect(f.replies).toHaveLength(2);
    else expect(f.replies.at(-1)).toMatchObject({ kind: "checked", current: mode === "same" });
  },
);

it("releases a stalled recheck at its shorter deadline", async () => {
  const f = setup();
  const r = read();
  f.sample.mockResolvedValueOnce({
    revision,
    current: f.current,
    observation,
    recheck: () => new Promise(() => {}),
  });
  f.send(ready);
  f.send(r);
  await vi.advanceTimersByTimeAsync(0);
  f.send({ ...r, kind: "check", revision, remainingMs: 50 });
  await vi.advanceTimersByTimeAsync(51);
  expect(f.sample.mock.calls[0]?.[1].aborted).toBe(true);
});
