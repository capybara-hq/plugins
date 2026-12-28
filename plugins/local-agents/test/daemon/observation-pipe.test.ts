import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeLocalObservationMachineFrame,
  encodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
  encodeServiceMessage,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { attachObservationPipe } from "../../daemon/observation-pipe.js";
import type { DriverObservation } from "../../daemon/protocol.js";

const identity = { generation: 20, incarnation: randomUUID() };
const placementId = randomUUID();
const registration = {
  ...identity,
  type: "register" as const,
  placementId,
  digest: `sha256:${"a".repeat(64)}`,
};
const cap = 8192;
const register = (frame = registration) =>
  Buffer.from(encodeServiceMessage(encodeLocalObservationMachineFrame(frame, cap)));
function challenge(treeIds: string[], overrides: Partial<LocalObservationKernelFrame> = {}) {
  return Buffer.from(
    encodeServiceMessage(
      encodeLocalObservationKernelFrame(
        {
          ...identity,
          type: "challenge",
          index: 0,
          total: 1,
          challenge: randomUUID(),
          treeIds,
          ...overrides,
        },
        cap,
      ),
    ),
  );
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "obs-"));
  const path = join(dir, "io");
  const server = createServer();
  const sockets: Socket[] = [];
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const daemon = connect(path);
  sockets.push(daemon);
  const [peer] = (await accepted) as [Socket];
  sockets.push(peer);
  const states = new Map<string, DriverObservation>();
  const sample = vi.fn((_placement: string, _selected: ReadonlySet<string>) => states);
  const decoder = new ServiceMessageDecoder();
  const replies: LocalObservationMachineFrame[] = [];
  peer.on("data", (chunk: Buffer) => {
    for (const raw of decoder.push(chunk))
      replies.push(decodeLocalObservationMachineFrame(raw, cap));
  });
  const pipe = attachObservationPipe(daemon, placementId, sample);
  async function next() {
    while (!replies.length) await once(peer, "data");
    return replies.shift();
  }
  return { peer, daemon, states, sample, pipe, next };
}

it("echoes exactly one split register and samples coalesced fragments in server order", async () => {
  const { peer, daemon, states, sample, next } = await fixture();
  const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  states.set(b, "idle").set(a, "running").set(d, "running");
  const id = randomUUID();
  const start = register();
  for (const part of [start.subarray(0, 2), start.subarray(2, 40)]) {
    const read = once(daemon, "data");
    peer.write(part);
    await read;
    expect(sample).not.toHaveBeenCalled();
  }
  peer.write(
    Buffer.concat([
      start.subarray(40),
      challenge([a, b], { challenge: id, total: 2 }),
      challenge([c], { challenge: id, total: 2, index: 1 }),
    ]),
  );
  expect(await next()).toEqual(registration);
  const report = { ...identity, type: "report", challenge: id };
  expect(await next()).toEqual({
    ...report,
    seq: 1,
    rows: [
      { treeId: a, state: "running" },
      { treeId: b, state: "idle" },
    ],
  });
  expect(await next()).toEqual({ ...report, seq: 2, rows: [{ treeId: c, state: "withdrawn" }] });
  expect(sample.mock.calls).toEqual([
    [placementId, new Set([a, b])],
    [placementId, new Set([c])],
  ]);
});

it("withdraws on lost confidence, preserves sequence and does not retag a prior selection", async () => {
  const { peer, states, sample, pipe, next } = await fixture();
  const a = randomUUID(),
    b = randomUUID(),
    id = randomUUID(),
    fresh = randomUUID();
  states.set(a, "running");
  pipe.changed(a);
  expect(sample).not.toHaveBeenCalled();
  peer.write(Buffer.concat([register(), challenge([a], { challenge: id })]));
  await next();
  await next();
  pipe.changed(a);
  states.delete(a);
  pipe.changed(a);
  expect(await next()).toMatchObject({
    seq: 2,
    challenge: id,
    rows: [{ treeId: a, state: "withdrawn" }],
  });
  states.set(a, "idle");
  pipe.changed(a);
  expect(await next()).toMatchObject({
    seq: 3,
    challenge: id,
    rows: [{ treeId: a, state: "idle" }],
  });
  peer.write(challenge([b], { challenge: fresh }));
  expect(await next()).toMatchObject({ seq: 1, challenge: fresh });
  sample.mockClear();
  pipe.changed(a);
  peer.write(
    Buffer.concat([
      challenge([a], { challenge: id }),
      challenge([a], { generation: 1 }),
      challenge([a], { incarnation: randomUUID() }),
      challenge([a], { index: 1, total: 2 }),
      challenge([a], { challenge: fresh }),
      challenge([a], { challenge: fresh, index: 1, total: 2 }),
      challenge([b], { challenge: randomUUID() }),
    ]),
  );
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: b, state: "withdrawn" }] });
  expect(sample.mock.calls).toEqual([[placementId, new Set([b])]]);
});

it("accepts only increasing, disjoint fragments and never infers a missing fragment", async () => {
  const { peer, sample, next } = await fixture();
  const a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  const meta = { challenge: randomUUID(), total: 4 };
  peer.write(
    Buffer.concat([
      register(),
      challenge([a], meta),
      challenge([a, b], { ...meta, index: 1 }),
      challenge([c], { ...meta, index: 2 }),
      challenge([b], { ...meta, index: 1 }),
      challenge([b], { ...meta, total: 5, index: 3 }),
      challenge([b], { ...meta, index: 3 }),
    ]),
  );
  await next();
  for (const [index, treeId] of [a, c, b].entries()) {
    expect(await next()).toMatchObject({ seq: index + 1, rows: [{ treeId, state: "withdrawn" }] });
  }
  expect(sample).toHaveBeenCalledTimes(3);
});

it("reserves all eight report slots for a full window and covers 1024 reversed trees", async () => {
  const { peer, states, sample, next, pipe } = await fixture();
  const trees = Array.from({ length: 1024 }, () => randomUUID());
  for (const id of [...trees].reverse()) states.set(id, "running");
  peer.write(register());
  await next();
  const seen: string[] = [];
  for (const page of [0, 512]) {
    const id = randomUUID();
    for (let index = 0; index < 8; index++) {
      const start = page + index * 64;
      const ids = trees.slice(start, start + 64);
      peer.write(challenge(ids, { challenge: id, total: 8, index }));
      const report = await next();
      if (report?.type !== "report") throw Error("expected report");
      expect(report).toMatchObject({ challenge: id, seq: index + 1 });
      expect(report.rows.every((row) => row.state === "running")).toBe(true);
      seen.push(...report.rows.map((r) => r.treeId));
      states.delete(trees[page] as string);
      pipe.changed(trees[page] as string);
    }
  }
  expect(seen).toEqual(trees);
  expect(sample).toHaveBeenCalledTimes(16);
});

it("drops backlogged updates and contains sampler failures without awaiting drain on exit", async () => {
  const { peer, daemon, sample, states, next, pipe } = await fixture();
  const id = randomUUID();
  states.set(id, "running");
  peer.write(Buffer.concat([register(), challenge([id])]));
  await next();
  await next();
  const backpressure = vi.spyOn(daemon, "writableNeedDrain", "get").mockReturnValue(true);
  states.set(id, "idle");
  pipe.changed(id);
  backpressure.mockReturnValue(false);
  sample.mockImplementationOnce(() => {
    throw Error("driver unavailable");
  });
  expect(() => pipe.changed(id)).not.toThrow();
  expect(await next()).toMatchObject({ seq: 2, rows: [{ treeId: id, state: "withdrawn" }] });
  backpressure.mockReturnValue(true);
  pipe.close();
  expect(daemon.destroyed).toBe(true);
  sample.mockClear();
  pipe.changed(id);
  expect(sample).not.toHaveBeenCalled();
});

it.each([
  ["wrong placement", register({ ...registration, placementId: randomUUID() })],
  ["re-registration", Buffer.concat([register(), register()])],
  ["missing registration", challenge([randomUUID()])],
  ["zero length", Buffer.alloc(4)],
  ["oversized length", Buffer.from([0, 0, 32, 1])],
  ["bad SDK frame", Buffer.from([0, 0, 0, 1, 2])],
] as const)("retires only the private pipe on %s", async (_name, bytes) => {
  const { peer, daemon, sample } = await fixture();
  const closed = once(daemon, "close");
  peer.write(Buffer.concat([bytes, challenge([randomUUID()])]));
  await closed;
  expect(sample).not.toHaveBeenCalled();
});

it("never completes a truncated old frame using a replacement socket", async () => {
  const old = await fixture();
  const data = Buffer.concat([register(), challenge([randomUUID()])]);
  const closed = once(old.daemon, "close");
  old.peer.end(data.subarray(0, -1));
  await closed;
  const fresh = await fixture();
  fresh.peer.write(
    Buffer.concat([
      register({ ...registration, generation: 21 }),
      challenge([randomUUID()], { generation: 21 }),
    ]),
  );
  expect(await fresh.next()).toMatchObject({ generation: 21, type: "register" });
  expect(await fresh.next()).toMatchObject({ generation: 21, type: "report" });
  expect(old.sample).not.toHaveBeenCalled();
});

function flushed() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

it("coalesces bursts, samples latest state, and bounds unchanged tree reads", async () => {
  const { peer, states, next, pipe, sample } = await fixture();
  const a = randomUUID(),
    b = randomUUID(),
    unknown = randomUUID();
  states.set(a, "running");
  peer.write(Buffer.concat([register(), challenge([a, b])]));
  await next();
  await next();
  sample.mockClear();
  for (let i = 0; i < 1000; i++) {
    pipe.changed(a);
    pipe.changed(b);
    pipe.changed(unknown);
  }
  states.set(a, "idle").set(b, "running");
  expect(await next()).toMatchObject({
    seq: 2,
    rows: [
      { treeId: a, state: "idle" },
      { treeId: b, state: "running" },
    ],
  });
  expect(sample.mock.calls).toEqual([[placementId, new Set([a, b])]]);
  for (let i = 0; i < 12; i++) {
    pipe.changed(a);
    await flushed();
  }
  expect(sample).toHaveBeenCalledTimes(8);
  states.delete(a);
  pipe.changed(a);
  peer.write(challenge([a]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: a, state: "withdrawn" }] });
});

it("bounds reports on repeated transitions even with one selected tree", async () => {
  const { peer, pipe, sample, states, next } = await fixture();
  const id = randomUUID();
  peer.write(Buffer.concat([register(), challenge([id])]));
  await next();
  await next();
  for (let seq = 2; seq <= 8; seq++) {
    states.set(id, seq % 2 === 0 ? "idle" : "running");
    pipe.changed(id);
    expect(await next()).toMatchObject({ seq });
  }
  states.delete(id);
  pipe.changed(id);
  await flushed();
  expect(sample).toHaveBeenCalledTimes(8);
  peer.write(challenge([id]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: id, state: "withdrawn" }] });
});

it.each([
  [25_000, 25_000],
  [0, 500],
  [500, 0],
  [-1, -1],
])(
  "expires scheduled changes when elapsed time is %d monotonic and %d wall",
  async (mono, wall) => {
    const { peer, pipe, sample, states, next } = await fixture();
    const id = randomUUID();
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    peer.write(Buffer.concat([register(), challenge([id])]));
    await next();
    await next();
    states.set(id, "running");
    pipe.changed(id);
    monotonic.mockReturnValue(1_000 + mono);
    clock.mockReturnValue(1_000 + wall);
    await flushed();
    pipe.changed(id);
    await flushed();
    expect(sample).toHaveBeenCalledTimes(1);
    peer.write(challenge([id]));
    expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: id, state: "running" }] });
  },
);

it("drops a sample that expires while being assembled", async () => {
  const { peer, pipe, sample, states, next } = await fixture();
  const id = randomUUID();
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  peer.write(Buffer.concat([register(), challenge([id])]));
  await next();
  await next();
  sample.mockImplementationOnce(() => {
    clock.mockReturnValue(26_000);
    return states.set(id, "running");
  });
  pipe.changed(id);
  await flushed();
  peer.write(challenge([id]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: id, state: "running" }] });
});

it("cancels scheduled updates synchronously when the owner closes the channel", async () => {
  const { peer, pipe, sample, states, next } = await fixture();
  const id = randomUUID();
  peer.write(Buffer.concat([register(), challenge([id])]));
  await next();
  await next();
  states.set(id, "running");
  pipe.changed(id);
  pipe.close();
  pipe.close();
  await flushed();
  expect(sample).toHaveBeenCalledTimes(1);
});

it("limits rapid challenge rotation and does not evict an unexpired ID", async () => {
  const { peer, pipe, states, sample, next } = await fixture();
  const id = randomUUID();
  const frames = Array.from({ length: 9 }, () => challenge([id]));
  peer.write(Buffer.concat([register(), ...frames]));
  await next();
  for (let i = 0; i < 8; i++) expect(await next()).toMatchObject({ seq: 1 });
  states.set(id, "running");
  pipe.changed(id);
  expect(await next()).toMatchObject({ seq: 2 });
  expect(sample).toHaveBeenCalledTimes(9);
});

it("bounds unsolicited traffic before sampling repeated challenges", async () => {
  const { daemon, sample } = await fixture();
  const closed = once(daemon, "close");
  const replay = challenge([randomUUID()]);
  daemon.emit("data", Buffer.concat([register(), ...Array<Buffer>(65).fill(replay)]));
  await closed;
  expect(sample).not.toHaveBeenCalled();
});

it("yields between coalesced challenge fragments and observes changes before sampling", async () => {
  const { peer, daemon, states, sample, next } = await fixture();
  peer.write(register());
  await next();
  const ids = Array.from({ length: 8 }, () => randomUUID());
  const key = randomUUID();
  const frames = ids.map((id, index) => challenge([id], { challenge: key, index, total: 8 }));
  for (const id of ids) states.set(id, "running");
  // Deliver exactly one chunk. Ordinary callbacks must run before the burst drains.
  daemon.emit("data", Buffer.concat(frames));
  await flushed();
  expect(sample).toHaveBeenCalledTimes(1);
  states.clear();
  for (const [i, treeId] of ids.entries()) {
    expect(await next()).toMatchObject({
      challenge: key,
      seq: i + 1,
      rows: [{ treeId, state: i ? "withdrawn" : "running" }],
    });
  }
});

it("discards queued challenges before sampling on close", async () => {
  const { peer, daemon, next, pipe, sample } = await fixture();
  peer.write(register());
  await next();
  daemon.emit("data", Buffer.concat(Array.from({ length: 8 }, () => challenge([randomUUID()]))));
  pipe.close();
  await flushed();
  expect(sample).not.toHaveBeenCalled();
});

it("charges time waiting for the rest of a frame and its sampling slot", async () => {
  const { peer, daemon, next, sample } = await fixture();
  peer.write(register());
  await next();
  const mono = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const wall = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const split = challenge([randomUUID()]);
  daemon.emit("data", split.subarray(0, 1));
  mono.mockReturnValue(25_999);
  wall.mockReturnValue(25_999);
  daemon.emit("data", split.subarray(1));
  mono.mockReturnValue(26_000);
  wall.mockReturnValue(26_000);
  await flushed();
  expect(sample).not.toHaveBeenCalled();
  const fresh = randomUUID();
  peer.write(challenge([fresh]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: fresh, state: "withdrawn" }] });
});

it("yields between batches of changed trees and cancels remaining work", async () => {
  const { peer, states, pipe, sample, next } = await fixture();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const key = randomUUID();
  peer.write(register());
  await next();
  for (const [index, treeId] of ids.entries()) {
    peer.write(challenge([treeId], { challenge: key, index, total: 3 }));
    await next();
  }
  sample.mockClear();
  for (const id of ids) {
    states.set(id, "running");
    pipe.changed(id);
  }
  await flushed();
  expect(sample).toHaveBeenCalledTimes(1);
  pipe.close();
  await flushed();
  expect(sample).toHaveBeenCalledTimes(1);
});

it("cancels a pending change on rotation before the next scheduled sample", async () => {
  const { peer, daemon, states, sample, pipe, next } = await fixture();
  const old = randomUUID(),
    fresh = randomUUID();
  peer.write(Buffer.concat([register(), challenge([old])]));
  await next();
  await next();
  sample.mockClear();
  states.set(old, "running");
  pipe.changed(old);
  daemon.emit("data", challenge([fresh]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: fresh, state: "withdrawn" }] });
  expect(sample.mock.calls).toEqual([[placementId, new Set([fresh])]]);
});

it("drops a queued sample if the writer blocks before its slot", async () => {
  const { daemon, peer, next, sample } = await fixture();
  peer.write(register());
  await next();
  daemon.emit("data", challenge([randomUUID()]));
  const blocked = vi.spyOn(daemon, "writableNeedDrain", "get").mockReturnValue(true);
  await flushed();
  blocked.mockReturnValue(false);
  const id = randomUUID();
  peer.write(challenge([id]));
  expect(await next()).toMatchObject({ seq: 1, rows: [{ treeId: id, state: "withdrawn" }] });
  expect(sample.mock.calls).toEqual([[placementId, new Set([id])]]);
});

it.each(["frames", "bytes"])("caps queued %s across input quota windows", async (limit) => {
  const { peer, daemon, sample, next } = await fixture();
  peer.write(register());
  await next();
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
  const start = performance.now();
  const frame =
    limit === "frames"
      ? challenge([randomUUID()])
      : Buffer.from(encodeServiceMessage(Buffer.alloc(cap)));
  const n = limit === "frames" ? 34 : 9;
  const batch = Buffer.concat(Array<Buffer>(n).fill(frame));
  daemon.emit("data", batch);
  expect(daemon.destroyed).toBe(false);
  clock.mockReturnValue(start + 20_001);
  daemon.emit("data", batch);
  expect(daemon.destroyed).toBe(true);
  await flushed();
  expect(sample).not.toHaveBeenCalled();
});

it("checks only selected live changes and saves the report budget through repeated signals", async () => {
  const { peer, daemon, states, sample, pipe, next } = await fixture();
  const id = randomUUID();
  const read = vi.fn(() => states.get(id));
  states.set(id, "running");
  pipe.changed(id, read);
  peer.write(Buffer.concat([register(), challenge([id])]));
  await next();
  await next();
  pipe.changed(randomUUID(), read);
  const drain = vi.spyOn(daemon, "writableNeedDrain", "get").mockReturnValue(true);
  pipe.changed(id, read);
  drain.mockReturnValue(false);
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 32; i++) {
    pipe.changed(id, read);
    await flushed();
  }
  expect(sample).toHaveBeenCalledOnce();
  states.delete(id);
  pipe.changed(id, read);
  expect(await next()).toMatchObject({ seq: 2, rows: [{ treeId: id, state: "withdrawn" }] });
  pipe.close();
  read.mockClear();
  pipe.changed(id, read);
  expect(read).not.toHaveBeenCalled();
});
