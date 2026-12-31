import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  decodeLocalSessionReadRequestFrame,
  encodeLocalSessionReadReplyFrame,
  type LocalSessionReadReady,
  type LocalSessionReadRequest,
  matchesLocalSessionReadReply,
  parseLocalSessionReadReply,
  readLocalSessionReadBodyLength,
} from "@capybara-hq/plugin-sdk";

type Request = LocalSessionReadRequest;
type Ready = LocalSessionReadReady;
type Receipt = { mono: number; wall: number };
const lifetime = 5000;
const replayLimit = 64;
// Reads may be cancelled upstream before the daemon sees them. One full
// replay window of read/check pairs plus registration may arrive together.
const burstLimit = replayLimit * 2 + 1;
const now = (): Receipt => ({ mono: performance.now(), wall: Date.now() });
function remaining(start: Receipt, budget: number, expiresAt = Infinity) {
  const end = now();
  const mono = end.mono - start.mono;
  const wall = end.wall - start.wall;
  if (mono < 0 || wall < 0 || Math.abs(mono - wall) > 50) return 0;
  return Math.max(0, Math.floor(Math.min(budget, expiresAt - start.wall) - Math.max(mono, wall)));
}

export type ReadSnapshot = {
  revision: string | null;
  observation: unknown;
  current: () => boolean;
  recheck?: ((withinBudget?: () => boolean) => Promise<boolean>) | undefined;
};
type Sample = (
  request: Extract<Request, { kind: "read" }>,
  signal: AbortSignal,
  remaining: () => number,
) => Promise<ReadSnapshot | undefined>;
type Slot = {
  request: Request;
  controller: AbortController;
  left: () => number;
  timer: ReturnType<typeof setTimeout>;
  proof?: Pick<ReadSnapshot, "revision" | "current" | "recheck">;
};

function echo(r: Request) {
  const { launchId, placementId, readConnectionId, requestId, treeId, turnId, method } = r;
  return { launchId, placementId, readConnectionId, requestId, treeId, turnId, method };
}

/** One bounded fragment buffer; charge all bytes to the arrival of the first header byte. */
function reader(receive: (value: Ready | Request, start: Receipt) => void, close: () => void) {
  let bytes = Buffer.alloc(4);
  let used = 0;
  let stopped = false;
  let start = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function completePart() {
    if (used === 4) {
      const length = readLocalSessionReadBodyLength(bytes, cap);
      if (!length) return close();
      const frame = Buffer.alloc(4 + length);
      bytes.copy(frame);
      bytes = frame;
      return;
    }
    clearTimeout(timer);
    const request = decodeLocalSessionReadRequestFrame(bytes, cap);
    if (!request || !remaining(start, lifetime)) return close();
    bytes = Buffer.alloc(4);
    used = 0;
    receive(request, start);
  }
  function data(chunk: Buffer) {
    const arrival = now();
    let offset = 0;
    let frames = 0;
    try {
      while (!stopped && offset < chunk.length) {
        if (!used) {
          if (++frames > burstLimit) return close();
          start = arrival;
          timer = setTimeout(close, lifetime).unref();
        }
        const n = Math.min(bytes.length - used, chunk.length - offset);
        chunk.copy(bytes, used, offset, offset + n);
        offset += n;
        used += n;
        if (used !== bytes.length) return;
        completePart();
      }
    } catch {
      close();
    }
  }
  return {
    data,
    clear: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

class ReadPipe {
  private binding?: Ready;
  private closed = false;
  private readonly connections = new Set<string>();
  private readonly recent = new Map<string, number>();
  private readonly slots = new Map<string, Slot>();
  private readonly input = reader(
    (r, start) => this.receive(r, start),
    () => this.close(),
  );
  constructor(
    private readonly socket: Socket,
    private readonly placementId: string,
    private readonly sample: Sample,
  ) {
    socket.once("end", this.close);
    socket.unref();
    socket.on("error", this.close);
    socket.once("close", () => {
      socket.off("error", this.close);
      this.close();
    });
    socket.on("data", this.input.data);
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.socket.off("data", this.input.data);
    this.socket.off("end", this.close);
    // Failed writes can still deliver an error before the final close event.
    this.input.clear();
    this.reset();
    this.socket.destroy();
  };
  private reset() {
    for (const slot of this.slots.values()) this.release(slot);
    this.recent.clear();
  }
  private release(slot: Slot) {
    const id = slot.request.requestId;
    if (this.slots.get(id) !== slot) return;
    this.slots.delete(id);
    this.recent.set(id, performance.now() + lifetime);
    clearTimeout(slot.timer);
    slot.controller.abort();
  }
  private write(bytes: Uint8Array) {
    if (this.closed) return;
    const s = this.socket;
    try {
      if (!s.writable || s.writableLength !== 0 || s.writableNeedDrain || !s.write(bytes))
        this.close();
    } catch {
      this.close();
    }
  }
  private receive(r: Ready | Request, start: Receipt) {
    if (this.closed) return;
    const b = this.binding;
    if (
      r.placementId !== this.placementId ||
      (b && (r.digest !== b.digest || r.launchId !== b.launchId))
    )
      return this.close();
    if (r.kind === "ready") return this.bind(r);
    if (!b || r.readConnectionId !== b.readConnectionId) return this.close();
    const left = () => remaining(start, r.remainingMs, r.expiresAt);
    if (!left()) return;
    if (r.kind === "check") return void this.check(r, left).catch(this.close);
    this.admit(r, left);
  }
  private bind(r: Ready) {
    if (this.connections.has(r.readConnectionId) || this.connections.size >= 4096)
      return this.close();
    this.reset();
    this.binding = r;
    this.connections.add(r.readConnectionId);
    const bytes = encodeLocalSessionReadReplyFrame(r, cap);
    if (!bytes) return this.close();
    this.write(bytes);
  }
  private stale(r: Request, left: () => number) {
    const bytes = encodeLocalSessionReadReplyFrame(
      {
        ...echo(r),
        kind: "result",
        revision: null,
        observation: { state: "unavailable", reason: "stale" },
      },
      cap,
    );
    if (bytes && left()) this.write(bytes);
  }
  private admit(r: Extract<Request, { kind: "read" }>, left: () => number) {
    const t = performance.now();
    for (const [id, until] of this.recent) if (until <= t) this.recent.delete(id);
    if (this.recent.has(r.requestId)) return;
    if (this.recent.size >= replayLimit) return;
    if (
      this.slots.size >= 4 ||
      [...this.slots.values()].some((slot) => slot.request.treeId === r.treeId)
    ) {
      this.recent.set(r.requestId, t + lifetime);
      return this.stale(r, left);
    }
    const ms = left();
    if (!ms) return;
    const slot: Slot = {
      request: r,
      left,
      controller: new AbortController(),
      timer: setTimeout(() => this.release(slot), ms).unref(),
    };
    this.slots.set(r.requestId, slot);
    this.recent.set(r.requestId, Infinity);
    void this.run(slot, r).catch(() => this.release(slot));
  }
  private async run(slot: Slot, r: Extract<Request, { kind: "read" }>) {
    const signal = slot.controller.signal;
    const left = () => (signal.aborted ? 0 : slot.left());
    const remainingMs = left();
    if (!remainingMs) return this.release(slot);
    let snapshot: ReadSnapshot | undefined;
    try {
      snapshot = await this.sample({ ...r, remainingMs }, signal, left);
    } catch {
      snapshot = undefined;
    }
    if (!snapshot) {
      this.stale(r, left);
      return this.release(slot);
    }
    if (!left()) return this.release(slot);
    const { revision, current, observation } = snapshot;
    const reply = parseLocalSessionReadReply({ ...echo(r), kind: "result", revision, observation });
    if (!reply || !matchesLocalSessionReadReply(r, reply)) return this.release(slot);
    const bytes = encodeLocalSessionReadReplyFrame(reply, cap);
    if (!bytes || current() !== true || !left()) return this.release(slot);
    if (revision !== null) slot.proof = { revision, current, recheck: snapshot.recheck };
    this.write(bytes);
    if (revision === null) this.release(slot);
  }
  private async check(r: Extract<Request, { kind: "check" }>, left: () => number) {
    const slot = this.slots.get(r.requestId);
    if (!slot?.proof || slot.proof.revision !== r.revision) return;
    const expected = {
      ...slot.request,
      kind: "check",
      revision: r.revision,
      remainingMs: r.remainingMs,
    };
    if (!isDeepStrictEqual(r, expected)) return;
    const proof = slot.proof;
    delete slot.proof;
    try {
      const budget = Math.min(slot.left(), left());
      if (!budget) return;
      clearTimeout(slot.timer);
      slot.timer = setTimeout(() => this.release(slot), budget).unref();
      let current = false;
      try {
        current =
          proof.current() === true &&
          (!proof.recheck ||
            ((await proof.recheck(
              () => left() > 0 && slot.left() > 0 && !slot.controller.signal.aborted,
            )) === true &&
              proof.current() === true));
      } catch {
        // Losing this proof must not invalidate unrelated sessions.
      }
      const bytes = encodeLocalSessionReadReplyFrame(
        { ...echo(r), kind: "checked", revision: r.revision, current },
        cap,
      );
      if (bytes && slot.left() && left() && !slot.controller.signal.aborted) this.write(bytes);
    } finally {
      this.release(slot);
    }
  }
}

/** Only the private supervisor socket. No service dispatcher or daemon lifecycle access. */
export function attachSessionReadPipe(socket: Socket, placementId: string, sample: Sample) {
  const pipe = new ReadPipe(socket, placementId, sample);
  return { close: pipe.close };
}
