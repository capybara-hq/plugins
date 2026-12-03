// The event emitter: the daemon's frames to the device's event socket (SDK
// `DEVICE_SERVICE_EVENT_SOCKET_ENV`). The device numbers the events it relays, so the `seq` here is
// only the daemon's own count. Every body is `{ conversationId, events } | { conversationId, state }
// | { conversationId, delta }`, kept within EXTERNAL_EVENT_LIMITS: long text is split into
// continuation messages, long output is trimmed.

import { appendFile, readFile, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  EXTERNAL_EVENT_LIMITS,
  type ExternalConversationState,
  type ExternalEvent,
  encodeServiceEventFrame,
} from "@capybara-hq/plugin-sdk";
import type { DriverEvent } from "./protocol.js";

const ENC = new TextEncoder();
const bytes = (s: string): number => ENC.encode(s).length;

/** Activity details and turn errors are trimmed to this (well inside the SDK limit). */
export const DETAIL_MAX_BYTES = 16 * 1024;

/** Bytes of one frame body kept free for the envelope around the events. */
const ENVELOPE_BYTES = 4096;

export type EventBody =
  | { conversationId: string; events: ExternalEvent[] }
  | { conversationId: string; state: ExternalConversationState }
  | { conversationId: string; delta: { messageId: string; text: string } };

/** An id the SDK accepts: invalid characters become `_`, room is left for `-<n>` suffixes. */
export function safeId(id: string, max = 120): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, max);
  return cleaned === "" ? "x" : cleaned;
}

/** Cuts `s` to at most `max` UTF-8 bytes at a character boundary. */
function headBytes(s: string, max: number): string {
  if (max <= 0) return "";
  if (bytes(s) <= max) return s;
  // the largest prefix within the limit (the byte count only grows with the prefix)
  let lo = 0;
  let hi = Math.min(s.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(s.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  // never end inside a surrogate pair
  const last = s.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** Text over `maxBytes` is cut and says how much stayed on the device. */
export function trimText(text: string, maxBytes = DETAIL_MAX_BYTES): string {
  if (bytes(text) <= maxBytes) return text;
  const note = (n: number) => `… (${n} more characters on the device)`;
  // the note's size depends on the count: settle on it in two passes
  let head = headBytes(text, maxBytes - bytes(note(text.length)));
  head = headBytes(head, maxBytes - bytes(note(text.length - head.length)));
  return `${head}${note(text.length - head.length)}`;
}

function trimTitle(title: string): string {
  const t = title.trim() === "" ? "Activity" : title;
  const chars = [...t];
  return chars.length <= EXTERNAL_EVENT_LIMITS.titleChars
    ? t
    : `${chars.slice(0, EXTERNAL_EVENT_LIMITS.titleChars - 1).join("")}…`;
}

function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max).join("");
}

/** Splits `text` into pieces of at most `maxBytes` UTF-8 bytes, never inside a character. */
export function splitText(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest !== "") {
    const piece = headBytes(rest, maxBytes);
    // a limit smaller than one character still moves on
    const take = piece === "" ? ([...rest][0] ?? rest) : piece;
    out.push(take);
    rest = rest.slice(take.length);
  }
  return out;
}

const jsonBytes = (e: ExternalEvent): number => bytes(JSON.stringify(e));

/** The messages of one assistant message: the first keeps the id, the rest are `<id>-<n>`. */
function messageEvents(messageId: string, text: string): ExternalEvent[] {
  const id = safeId(messageId);
  let size: number = EXTERNAL_EVENT_LIMITS.textBytes;
  for (;;) {
    const pieces = splitText(text, size);
    const events = pieces.map(
      (piece, i): ExternalEvent => ({
        type: "external_message",
        payload: {
          messageId: i === 0 ? id : `${id}-${i}`,
          role: "assistant",
          text: piece,
        },
      }),
    );
    // JSON escaping can grow a piece past the event limit: cut smaller pieces then
    if (events.every((e) => jsonBytes(e) <= EXTERNAL_EVENT_LIMITS.eventBytes) || size <= 256)
      return events.length > 0
        ? events
        : [{ type: "external_message", payload: { messageId: id, role: "assistant", text: "" } }];
    size = Math.floor(size / 2);
  }
}

/** The options of a request: at most the limit, with every id once after `safeId`. */
function uniqueOptions<T extends { id: string }>(options: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const o of options) {
    const id = safeId(o.id, EXTERNAL_EVENT_LIMITS.optionIdChars);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(o);
  }
  return out.slice(0, EXTERNAL_EVENT_LIMITS.options);
}

/** The external events of one driver event (none for session and delta events). */
export function toExternalEvents(e: DriverEvent): ExternalEvent[] {
  switch (e.type) {
    case "message":
      return messageEvents(e.messageId, e.text);
    case "activity": {
      const detail = e.detail === undefined ? undefined : trimText(e.detail);
      return [
        {
          type: "external_activity",
          payload: {
            activityId: safeId(e.activityId, 128),
            title: trimTitle(e.title),
            ...(detail !== undefined && { detail }),
            status: e.status,
          },
        },
      ];
    }
    case "request": {
      const detail = e.detail === undefined ? undefined : trimText(e.detail);
      return [
        {
          type: "external_request",
          payload: {
            requestId: safeId(e.requestId, 128),
            title: trimTitle(e.title),
            ...(detail !== undefined && { detail }),
            options: uniqueOptions(e.options).map((o) => ({
              id: safeId(o.id, EXTERNAL_EVENT_LIMITS.optionIdChars),
              label: {
                zh: clip(o.label.zh, EXTERNAL_EVENT_LIMITS.titleChars),
                en: clip(o.label.en, EXTERNAL_EVENT_LIMITS.titleChars),
              },
            })),
          },
        },
      ];
    }
    case "turn": {
      const error = e.error === undefined ? undefined : trimText(e.error);
      return [
        {
          type: "external_turn",
          payload: { state: e.state, ...(error !== undefined && { error }) },
        },
      ];
    }
    default:
      return [];
  }
}

/** Groups events into frames within the event count and the body limits. */
export function batchEvents(events: ExternalEvent[]): ExternalEvent[][] {
  const maxBody = Math.min(
    EXTERNAL_EVENT_LIMITS.callBytes - ENVELOPE_BYTES,
    DEVICE_SERVICE_EVENT_MAX_BODY - ENVELOPE_BYTES,
  );
  const batches: ExternalEvent[][] = [];
  let current: ExternalEvent[] = [];
  let size = 0;
  for (const e of events) {
    const n = jsonBytes(e) + 1;
    if (
      current.length > 0 &&
      (current.length >= EXTERNAL_EVENT_LIMITS.events || size + n > maxBody)
    ) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(e);
    size += n;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** The delta bodies of a partial text: the text cut into pieces that fit one frame each. */
export function deltaBodies(conversationId: string, messageId: string, text: string): EventBody[] {
  const id = safeId(messageId, 128);
  return splitText(text, 16 * 1024).map((piece) => ({
    conversationId,
    delta: { messageId: id, text: piece },
  }));
}

export interface EventEmitterOptions {
  /** The device's event socket; undefined when the service runs without one (events are dropped). */
  socketPath: string | undefined;
  /** The file queued bodies are kept in until the device has them (survives a restart). */
  outboxFile: string;
  /** The first wait after a failed connection (default 500 ms); it doubles up to 20 times that. */
  retryMs?: number;
  log?: (message: string) => void;
}

/** Bodies kept for delivery at most; the oldest go first when the device stays away. */
const OUTBOX_MAX = 10_000;

/**
 * Sends event frames in order over one connection to the device, from a durable queue: `emit`
 * returns once the body is on disk, and a background loop delivers it, backing off while the
 * device's event socket is unreachable. Delivery is at least once (a restart resends what was
 * not yet written out); the events carry ids the kernel dedupes by. Partial text (deltas) is
 * lossy by nature and is dropped while no connection is up.
 */
export class EventEmitter {
  private socket: Socket | undefined;
  private connecting: Promise<Socket | undefined> | undefined;
  private pending: EventBody[] = [];
  private writes: Promise<void> = Promise.resolve();
  private seq = 0;
  private delivering = false;
  private closed = false;
  private wake: (() => void) | undefined;

  constructor(private readonly opts: EventEmitterOptions) {}

  /** Loads what an earlier process left queued and starts delivering it (never waits for it). */
  async init(): Promise<void> {
    if (this.opts.socketPath === undefined) return;
    try {
      const text = await readFile(this.opts.outboxFile, "utf8");
      for (const line of text.split("\n")) {
        if (line === "") continue;
        try {
          this.pending.push(JSON.parse(line) as EventBody);
        } catch {
          // a torn last line is lost, never fatal
        }
      }
    } catch {
      // no outbox yet
    }
    this.kick();
  }

  /** Queues one body durably; resolves once it is on disk, never when it is delivered. */
  emit(body: EventBody): Promise<void> {
    if (this.opts.socketPath === undefined || this.closed) return Promise.resolve();
    if ("delta" in body && (this.socket === undefined || this.socket.destroyed))
      return Promise.resolve();
    const step = this.writes.then(async () => {
      await appendFile(this.opts.outboxFile, `${JSON.stringify(body)}\n`, { mode: 0o600 });
      this.pending.push(body);
      if (this.pending.length > OUTBOX_MAX) {
        this.pending.splice(0, this.pending.length - OUTBOX_MAX);
        this.opts.log?.("event outbox is full: the oldest events were dropped");
      }
      this.kick();
    });
    this.writes = step.catch((e: unknown) => this.opts.log?.(`event outbox: ${String(e)}`));
    return step.catch(() => undefined);
  }

  /** The events of `conversationId` as bodies within the limits. */
  async emitEvents(conversationId: string, events: ExternalEvent[]): Promise<void> {
    for (const batch of batchEvents(events)) await this.emit({ conversationId, events: batch });
  }

  private kick(): void {
    this.wake?.();
    if (this.delivering || this.closed || this.pending.length === 0) return;
    this.delivering = true;
    void this.deliver().finally(() => {
      this.delivering = false;
    });
  }

  private async deliver(): Promise<void> {
    const base = this.opts.retryMs ?? 500;
    let wait = base;
    while (this.pending.length > 0 && !this.closed) {
      const sock = await this.connect();
      if (sock === undefined) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, wait);
          t.unref();
          this.wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wake = undefined;
        wait = Math.min(wait * 2, base * 20);
        continue;
      }
      wait = base;
      const body = this.pending[0];
      if (body === undefined) break;
      const frame = encodeServiceEventFrame({
        seq: ++this.seq,
        body: ENC.encode(JSON.stringify(body)),
      });
      const written = await new Promise<boolean>((resolve) =>
        sock.write(frame, (err) => resolve(err == null)),
      );
      if (!written) {
        this.drop(sock);
        continue;
      }
      this.pending.shift();
      if (this.pending.length === 0) this.compact();
    }
  }

  /** Empties the outbox file once everything in it was delivered. */
  private compact(): void {
    this.writes = this.writes.then(async () => {
      if (this.pending.length === 0) await writeFile(this.opts.outboxFile, "", { mode: 0o600 });
    });
    this.writes = this.writes.catch((e: unknown) => this.opts.log?.(`event outbox: ${String(e)}`));
  }

  private connect(): Promise<Socket | undefined> {
    if (this.socket !== undefined && !this.socket.destroyed) return Promise.resolve(this.socket);
    this.connecting ??= new Promise<Socket | undefined>((resolve) => {
      const sock = connect(this.opts.socketPath as string);
      sock.once("connect", () => {
        this.socket = sock;
        sock.removeAllListeners("error");
        sock.on("error", () => this.drop(sock));
        sock.on("close", () => this.drop(sock));
        resolve(sock);
      });
      sock.once("error", (e) => {
        this.opts.log?.(`event socket: ${e.message}`);
        sock.destroy();
        resolve(undefined);
      });
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private drop(sock: Socket): void {
    if (this.socket === sock) this.socket = undefined;
    sock.destroy();
  }

  /** Gives delivery a moment to catch up, then stops; what is left stays in the outbox file. */
  async close(drainMs = 1000): Promise<void> {
    await this.writes;
    if (this.delivering && this.pending.length > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, drainMs);
        t.unref();
        const poll = setInterval(() => {
          if (this.pending.length === 0) {
            clearTimeout(t);
            resolve();
          }
        }, 10);
        poll.unref();
        setTimeout(() => clearInterval(poll), drainMs + 50).unref();
      });
    }
    this.closed = true;
    this.wake?.();
    this.socket?.end();
    this.socket = undefined;
  }
}
