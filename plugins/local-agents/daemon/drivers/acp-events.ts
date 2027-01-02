import type { DriverEvent } from "../protocol.js";

type Output = Extract<
  DriverEvent,
  { type: "notice" | "activity" | "request" | "request_closed" | "message" | "delta" }
>;
const BURST = 100;
const PER_SECOND = 20;
// At most 75 seconds of backlog at the sustained rate, independent of turn length.
const MAX_PENDING = PER_SECOND * 75;
const MAX_CALLS = 2000;
const UPDATE_MS = 250;

/** One bounded queue per turn. Lifecycle and permission-mode checks never wait on this queue. */
export class AcpEvents {
  private tokens = BURST;
  private last = performance.now();
  private readonly pending = new Map<string, { event: Output; due: number }>();
  private readonly sent = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private finish: (() => void) | undefined;
  private closed = false;
  constructor(
    private readonly deliver: (e: Output) => void,
    private readonly overflow: () => void,
  ) {}
  push(event: Output) {
    if (this.closed) return;
    const now = performance.now();
    let due = now;
    let key: string;
    switch (event.type) {
      case "activity": {
        key = `a:${event.activityId}`;
        const last = this.sent.get(key);
        if (last === undefined) {
          if (this.sent.size >= MAX_CALLS) return this.overflow();
          this.sent.set(key, -Infinity);
        } else if (event.status === "running") due = Math.max(now, last + UPDATE_MS);
        break;
      }
      case "notice":
        key = `n:${event.noticeId}`;
        break;
      case "request":
        key = `r:${event.requestId}`;
        break;
      case "request_closed":
        key = `rc:${event.requestId}`;
        break;
      default:
        key = `m:${event.messageId}`;
    }
    if (!this.pending.has(key) && this.pending.size >= MAX_PENDING) return this.overflow();
    this.pending.set(key, { event, due });
    this.pump();
  }
  private pump() {
    if (this.closed) return;
    const now = performance.now();
    this.tokens = Math.min(BURST, this.tokens + ((now - this.last) * PER_SECOND) / 1000);
    this.last = now;
    let delay = Infinity;
    for (const [key, { event, due }] of this.pending) {
      if (this.tokens < 1) {
        delay = Math.min(delay, ((1 - this.tokens) * 1000) / PER_SECOND);
        break;
      }
      if (due > now) {
        delay = Math.min(delay, due - now);
        continue;
      }
      this.tokens--;
      this.pending.delete(key);
      if (event.type === "activity") {
        if (event.status === "running") this.sent.set(key, now);
        else this.sent.delete(key);
      }
      this.deliver(event);
    }
    if (!this.pending.size) {
      const done = this.finish;
      this.finish = undefined;
      done?.();
      return;
    }
    if (!this.timer)
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          this.pump();
        },
        Math.max(1, Math.ceil(delay)),
      );
  }
  drain(done: () => void) {
    if (this.closed) return;
    this.finish = done;
    this.pump();
  }
  /** A dead peer cannot wait for the pacing timer. Only the bounded, coalesced
   * output survives. Never publish a question the process can no longer answer. */
  flushOutput() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.finish = undefined;
    for (const { event } of this.pending.values()) {
      if (
        event.type === "activity" ||
        event.type === "message" ||
        event.type === "notice" ||
        event.type === "request_closed"
      )
        this.deliver(event);
    }
    this.pending.clear();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending.clear();
    this.sent.clear();
    this.finish = undefined;
  }
}
