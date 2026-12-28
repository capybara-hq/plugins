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
const MAX_BYTES = 128 * 1024;
const MAX_FRAMES = 65;
const LIFETIME = 25_000;
type Receipt = { mono: number; wall: number };
type Sample = (
  placementId: string,
  trees: ReadonlySet<string>,
) => ReadonlyMap<string, DriverObservation>;
type Registration = Extract<LocalObservationMachineFrame, { type: "register" }>;
type State = DriverObservation | "withdrawn";

/** Bound the input before decoding, including split headers and invalid frames. */
function reader(receive: (raw: Buffer, receipt: Receipt) => void, close: () => void) {
  const storage = Buffer.allocUnsafe(FRAME + 4);
  let filled = 0;
  let need = 4;
  let start = performance.now();
  let receipt: Receipt = { mono: start, wall: Date.now() };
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
    if (bytes > MAX_BYTES) return close();
    const arrival = { mono: now, wall: Date.now() };
    let offset = 0;
    try {
      while (offset < chunk.length) {
        if (!filled) receipt = arrival;
        const size = Math.min(need - filled, chunk.length - offset);
        chunk.copy(storage, filled, offset, offset + size);
        filled += size;
        offset += size;
        if (filled < need) continue;
        if (need === 4) {
          const length = storage.readUInt32BE();
          if (length === 0 || length > FRAME || ++frames > MAX_FRAMES) return close();
          need += length;
        } else {
          receive(storage.subarray(4, need), receipt);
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
  private readonly seen = new Set<string>();
  private readonly sent = new Map<string, State>();
  private readonly pending = new Set<string>();
  private index = -1;
  private width = 0;
  private seq = 0;
  private updates = 0;
  constructor(
    readonly challenge: string,
    private readonly total: number,
    private readonly identity: Registration,
    private readonly socket: Socket,
    private readonly sample: Sample,
    private readonly receipt: Receipt,
  ) {}

  close() {
    this.pending.clear();
    this.seq = REPORTS;
  }

  private live() {
    const elapsed = performance.now() - this.receipt.mono;
    const wall = Date.now() - this.receipt.wall;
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

  changed(treeId: string, read?: () => DriverObservation | undefined) {
    if (!this.seen.has(treeId) || !this.canUpdate()) return;
    if (!this.live()) return this.close();
    // Check only the affected live tree. Never spend a resample slot on the same
    // state. The deferred report still samples the complete current binding.
    if (read && this.sent.get(treeId) === (read() ?? "withdrawn")) {
      this.pending.delete(treeId);
      return;
    }
    this.pending.add(treeId);
  }

  get hasChanges() {
    return this.pending.size > 0;
  }

  flushChanges() {
    if (!this.live()) return this.close();
    if (!this.canUpdate()) return this.pending.clear();
    const batch: string[] = [];
    for (const tree of this.pending) {
      this.pending.delete(tree);
      batch.push(tree);
      if (batch.length === this.width) break;
    }
    this.updates++;
    this.report(batch);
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

class ObservationPipe {
  private identity: Registration | undefined;
  private window: Selection | undefined;
  private closed = false;
  private readonly recent = new Map<string, number>();
  private readonly queue: { raw: Buffer; receipt: Receipt }[] = [];
  private bytes = 0;
  private scheduled: NodeJS.Immediate | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly placementId: string,
    private readonly sample: Sample,
  ) {}

  close = () => {
    if (this.closed) return;
    this.closed = true;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.queue.length = 0;
    this.window?.close();
    this.window = undefined;
    this.socket.destroy();
  };

  private select(raw: Buffer, receipt: Receipt) {
    const { identity, socket, sample } = this;
    if (!identity) return;
    const frame = decodeLocalObservationKernelFrame(raw, FRAME);
    if (frame.generation !== identity.generation || frame.incarnation !== identity.incarnation)
      return;
    if (frame.challenge !== this.window?.challenge) {
      if (!admit(this.recent, frame)) return;
      this.window?.close();
      this.window = new Selection(frame.challenge, frame.total, identity, socket, sample, receipt);
    }
    this.window.select(frame);
  }

  // Give stops and replies a poll phase between samples. Prioritize received
  // challenges so a rotation discards pending changes from its predecessor.
  private schedule() {
    if (this.closed || this.scheduled || !(this.queue.length || this.window?.hasChanges)) return;
    // A pending immediate needs a poll wakeup even when the service is idle.
    // close() cancels the only callback before the owner starts shutdown.
    this.scheduled = setImmediate(() => {
      if (this.closed || this.socket.destroyed) return this.close();
      try {
        const frame = this.queue.shift();
        if (frame) {
          this.bytes -= frame.raw.length;
          this.select(frame.raw, frame.receipt);
        } else if (this.window?.hasChanges) {
          this.window.flushChanges();
        }
      } catch {
        return this.close();
      }
      this.scheduled = undefined;
      this.schedule();
    });
  }

  receive = (raw: Buffer, receipt: Receipt) => {
    if (this.closed || this.socket.destroyed) return;
    if (!this.identity) {
      this.identity = register(this.socket, raw, this.placementId);
      if (!this.identity) this.close();
      return;
    }
    // The parser reuses its storage. Cap retained copies across quota windows.
    if (this.queue.length >= MAX_FRAMES || this.bytes + raw.length > MAX_BYTES) return this.close();
    this.bytes += raw.length;
    this.queue.push({ raw: Buffer.from(raw), receipt });
    this.schedule();
  };

  changed = (treeId: string, read?: () => DriverObservation | undefined) => {
    this.window?.changed(treeId, read);
    this.schedule();
  };
}

/** The caller owns launch verification. Only accept a dedicated inherited socket.
 * No service calls, transcript access, reconnects or periodic wakeups. */
export function attachObservationPipe(socket: Socket, placementId: string, sample: Sample) {
  const pipe = new ObservationPipe(socket, placementId, sample);
  socket.once("error", pipe.close);
  socket.once("end", pipe.close);
  socket.once("close", pipe.close);
  socket.unref();
  socket.on("data", reader(pipe.receive, pipe.close));
  return { changed: pipe.changed, close: pipe.close };
}
