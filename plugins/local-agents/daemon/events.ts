// The event emitter: the daemon's frames to the device's event socket (SDK
// `DEVICE_SERVICE_EVENT_SOCKET_ENV`). The device numbers the events it relays, so the `seq` here is
// only the daemon's own count. Every body is `{ conversationId, events } | { conversationId, state }
// | { conversationId, delta }`, kept within EXTERNAL_EVENT_LIMITS: long text is split into
// continuation messages, long output is trimmed.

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
            options: e.options.slice(0, EXTERNAL_EVENT_LIMITS.options).map((o) => ({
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
  /** How long a failed connection waits before the next attempt (default 500 ms). */
  retryMs?: number;
  log?: (message: string) => void;
}

/**
 * Sends event frames in order over one connection to the device. A frame that cannot be written
 * waits in memory and goes out on the next connection; the device keeps what it received until
 * the kernel has it.
 */
export class EventEmitter {
  private socket: Socket | undefined;
  private connecting: Promise<Socket | undefined> | undefined;
  private readonly queue: Uint8Array[] = [];
  private seq = 0;
  private draining: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly opts: EventEmitterOptions) {}

  /** Queues one body; resolves once the queue is written (or dropped for lack of a socket). */
  emit(body: EventBody): Promise<void> {
    if (this.opts.socketPath === undefined || this.closed) return Promise.resolve();
    this.queue.push(
      encodeServiceEventFrame({ seq: ++this.seq, body: ENC.encode(JSON.stringify(body)) }),
    );
    return this.drain();
  }

  /** The events of `conversationId` as frames within the limits. */
  async emitEvents(conversationId: string, events: ExternalEvent[]): Promise<void> {
    for (const batch of batchEvents(events)) await this.emit({ conversationId, events: batch });
  }

  private drain(): Promise<void> {
    this.draining ??= this.run().finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async run(): Promise<void> {
    while (this.queue.length > 0 && !this.closed) {
      const sock = await this.connect();
      if (sock === undefined) {
        await new Promise((r) => setTimeout(r, this.opts.retryMs ?? 500).unref());
        continue;
      }
      const frame = this.queue[0];
      if (frame === undefined) break;
      const written = await new Promise<boolean>((resolve) =>
        sock.write(frame, (err) => resolve(err == null)),
      );
      if (written) this.queue.shift();
      else this.drop(sock);
    }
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

  /** Writes what is queued (for a limited time) and closes the connection. */
  async close(drainMs = 2000): Promise<void> {
    if (this.queue.length > 0) {
      await Promise.race([this.drain(), new Promise((r) => setTimeout(r, drainMs).unref())]);
    }
    this.closed = true;
    this.socket?.end();
    this.socket = undefined;
  }
}
