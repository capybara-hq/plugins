import type { Socket } from "node:net";
import {
  decodeLocalObservationKernelFrame,
  decodeLocalObservationMachineFrame,
  encodeLocalObservationMachineFrame,
  encodeServiceMessage,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import type { DriverObservation } from "./protocol.js";

const FRAME = 8192;
const REPORTS = 8;
const LIFETIME = 25_000;
type Sample = (
  placementId: string,
  trees: ReadonlySet<string>,
) => ReadonlyMap<string, DriverObservation>;
type Registration = Extract<LocalObservationMachineFrame, { type: "register" }>;
type State = DriverObservation | "withdrawn";

/** Bound the input before decoding, including split headers and invalid frames. */
function reader(receive: (raw: Buffer) => void, close: () => void) {
  const storage = Buffer.allocUnsafe(FRAME + 4);
  let filled = 0;
  let need = 4;
  let start = performance.now();
  let bytes = 0;
  let frames = 0;
  return (chunk: Buffer) => {
    const now = performance.now();
    if (now - start >= 20_000) {
      start = now;
      bytes = 0;
      frames = 0;
    }
    bytes += chunk.length;
    if (bytes > 128 * 1024) return close();
    let offset = 0;
    try {
      while (offset < chunk.length) {
        const size = Math.min(need - filled, chunk.length - offset);
        chunk.copy(storage, filled, offset, offset + size);
        filled += size;
        offset += size;
        if (filled < need) continue;
        if (need === 4) {
          const length = storage.readUInt32BE();
          if (length === 0 || length > FRAME || ++frames > 65) return close();
          need += length;
        } else {
          receive(storage.subarray(4, need));
          need = 4;
          filled = 0;
        }
      }
    } catch {
      close();
    }
  };
}

function readStates(sample: Sample, placement: string, selected: readonly string[]) {
  const states = new Map<string, State>();
  try {
    const observed = sample(placement, new Set(selected));
    for (const id of selected) {
      const value = observed.get(id);
      states.set(id, value === "running" || value === "idle" ? value : "withdrawn");
    }
  } catch {
    for (const id of selected) states.set(id, "withdrawn");
  }
  return states;
}

/** One server-selected window. Each initial report fits its own fragment. A later
 * change never uses a wider reply than a received fragment could accommodate. */
class Selection {
  private readonly started = performance.now();
  private readonly wall = Date.now();
  private readonly seen = new Set<string>();
  private readonly sent = new Map<string, State>();
  private readonly pending = new Set<string>();
  private index = -1;
  private width = 0;
  private seq = 0;
  private updates = 0;
  private flush: NodeJS.Immediate | undefined;
  constructor(
    readonly challenge: string,
    private readonly total: number,
    private readonly identity: Registration,
    private readonly socket: Socket,
    private readonly sample: Sample,
  ) {}

  close() {
    if (this.flush) clearImmediate(this.flush);
    this.flush = undefined;
    this.pending.clear();
    this.seq = REPORTS;
  }

  private live() {
    const elapsed = performance.now() - this.started;
    const wall = Date.now() - this.wall;
    return (
      elapsed >= 0 &&
      elapsed < LIFETIME &&
      wall >= 0 &&
      wall < LIFETIME &&
      Math.abs(wall - elapsed) <= 100
    );
  }

  private writable() {
    return this.socket.writable && !this.socket.writableNeedDrain && !this.socket.destroyed;
  }

  select(frame: LocalObservationKernelFrame) {
    if (
      frame.total !== this.total ||
      frame.index <= this.index ||
      frame.treeIds.some((id) => this.seen.has(id))
    )
      return;
    this.index = frame.index;
    for (const id of frame.treeIds) this.seen.add(id);
    this.width = Math.max(this.width, frame.treeIds.length);
    if (!this.live()) return this.close();
    if (!this.writable() || this.seq >= REPORTS) return;
    this.report(frame.treeIds);
  }

  private report(ids: readonly string[]) {
    const { generation, incarnation, placementId } = this.identity;
    const states = readStates(this.sample, placementId, ids);
    const rows = Array.from(states, ([treeId, state]) => ({ treeId, state })).filter(
      (row) => this.sent.get(row.treeId) !== row.state,
    );
    if (!rows.length || !this.writable() || this.seq >= REPORTS) return;
    if (!this.live()) return this.close();
    const bytes = encodeLocalObservationMachineFrame(
      {
        type: "report",
        generation,
        incarnation,
        challenge: this.challenge,
        seq: ++this.seq,
        rows,
      },
      FRAME,
    );
    // A false write result also consumes this slot. Never replay a buffered report.
    this.socket.write(encodeServiceMessage(bytes));
    for (const row of rows) this.sent.set(row.treeId, row.state);
  }

  private canUpdate() {
    // Preserve slots for later fragments. Eight SDK reports inherently bound
    // output to 512 rows and 64 KiB. Bound unchanged resampling separately.
    return (
      this.seq + (this.total - this.index - 1) < REPORTS &&
      this.updates < REPORTS &&
      this.writable()
    );
  }

  changed(treeId: string) {
    if (!this.seen.has(treeId) || !this.canUpdate()) return;
    if (!this.live()) return this.close();
    this.pending.add(treeId);
    if (this.flush) return;
    this.flush = setImmediate(() => {
      try {
        const trees = [...this.pending];
        this.pending.clear();
        for (let i = 0; i < trees.length && this.canUpdate(); i += this.width) {
          if (!this.live()) return this.close();
          this.updates++;
          this.report(trees.slice(i, i + this.width));
        }
      } catch {
        this.close();
      } finally {
        this.flush = undefined;
      }
    }).unref();
  }
}

/** A replacement connection reuses this pipe. Keep the eight most recent
 * challenges fenced through their lifetime, even when a window rotates early. */
function admit(recent: Map<string, number>, frame: LocalObservationKernelFrame) {
  if (frame.index !== 0 || recent.has(frame.challenge)) return false;
  const now = performance.now();
  if (recent.size >= 8) {
    for (const [id, time] of recent) if (now - time >= LIFETIME) recent.delete(id);
    if (recent.size >= 8) return false;
  }
  recent.set(frame.challenge, now);
  return true;
}

function register(socket: Socket, raw: Buffer, placementId: string) {
  const registration = decodeLocalObservationMachineFrame(raw, FRAME);
  if (
    registration.type !== "register" ||
    registration.placementId !== placementId ||
    socket.writableNeedDrain ||
    !socket.writable
  )
    return undefined;
  socket.write(encodeServiceMessage(raw));
  return registration;
}

/** The caller owns launch verification. Only accept a dedicated inherited socket.
 * No service calls, transcript access, reconnects or timers that can keep it alive. */
export function attachObservationPipe(socket: Socket, placementId: string, sample: Sample) {
  let identity: Registration | undefined;
  let window: Selection | undefined;
  let closed = false;
  const recent = new Map<string, number>();

  function close() {
    if (closed) return;
    closed = true;
    window?.close();
    window = undefined;
    socket.destroy();
  }

  function receive(raw: Buffer) {
    if (closed || socket.destroyed) return;
    if (!identity) {
      identity = register(socket, raw, placementId);
      if (!identity) close();
      return;
    }
    const frame = decodeLocalObservationKernelFrame(raw, FRAME);
    if (frame.generation !== identity.generation || frame.incarnation !== identity.incarnation)
      return;
    if (frame.challenge !== window?.challenge) {
      if (!admit(recent, frame)) return;
      window?.close();
      window = new Selection(frame.challenge, frame.total, identity, socket, sample);
    }
    window.select(frame);
  }

  socket.once("error", close);
  socket.once("end", close);
  socket.once("close", close);
  socket.unref();
  socket.on("data", reader(receive, close));
  return {
    changed(treeId: string) {
      window?.changed(treeId);
    },
    close,
  };
}
