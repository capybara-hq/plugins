// The event emitter: the daemon's frames to the device's event socket (SDK
// `DEVICE_SERVICE_EVENT_SOCKET_ENV`). The device numbers the events it relays, so the `seq` here is
// only the daemon's own count. Every body is `{ conversationId, events } | { conversationId, state }
// | { conversationId, delta }`, kept within EXTERNAL_EVENT_LIMITS: long text is split into
// continuation messages, long output is trimmed. A background probe's result goes out as
// `{ detect } | { usage }` (no conversation).

import { randomBytes } from "node:crypto";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  EXTERNAL_EVENT_LIMITS,
  EXTERNAL_OPTION_ID_RE,
  type ExternalConversationState,
  type ExternalEvent,
  encodeServiceEventFrame,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { vendorDiagnostic } from "./failure.js";
import type { DeviceReportBody, DriverEvent } from "./protocol.js";

const ENC = new TextEncoder();
const bytes = (s: string): number => ENC.encode(s).length;

/** Activity details are trimmed to this (well inside the SDK limit). */
export const DETAIL_MAX_BYTES = 16 * 1024;

/** Bytes of one frame body kept free for the envelope around the events. */
const ENVELOPE_BYTES = 4096;

/**
 * What goes out in one frame. `id` is the body's number in the outbox (stable across restarts):
 * a body resent after a crash has the same one, so a receiver can drop the repeat. `epoch` names
 * the numbering: ids only grow within one epoch, and a new state directory (or a cursor that
 * cannot be read) starts a new epoch, so a receiver compares ids only within the same epoch.
 */
export type TreeEnded = Extract<ExternalEvent, { type: "tree_ended" }>;
function terminal(body: EventBody) {
  if (!("events" in body)) return;
  const event = body.events.find((e) => e.type === "tree_ended");
  if (!event) return;
  const { service, placementId, treeId } = event.payload;
  return JSON.stringify([service, placementId, treeId]);
}
export type EventBody =
  | { conversationId: string; id?: number; epoch?: string; events: ExternalEvent[] }
  | { conversationId: string; id?: number; epoch?: string; state: ExternalConversationState }
  | { conversationId: string; delta: { messageId: string; text: string } }
  /** A background probe's result: the machine's, not a conversation's. */
  | (DeviceReportBody & { id?: number; epoch?: string });

/** An epoch as kept in `<outboxFile>.epoch`. */
const EPOCH_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** An id the SDK accepts: invalid characters become `_`, room is left for `-<n>` suffixes. */
export function safeId(id: string, max = 120): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, max);
  return cleaned === "" ? "x" : cleaned;
}

/** Cuts `s` to at most `max` UTF-8 bytes at a character boundary. */
export function headBytes(s: string, max: number): string {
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

/** The options of a request: at most the limit, with every id once without rewriting it. */
export function uniqueOptions<T extends { id: string; decision: string }>(options: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const o of options) {
    const id = o.id;
    if (!EXTERNAL_OPTION_ID_RE.test(id)) throw Error("Invalid option id.");
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(o);
  }
  const shown = out.slice(0, EXTERNAL_EVENT_LIMITS.options);
  const refusal = (o: T) => o.decision === "deny" || o.decision === "cancel";
  const fallback = out.find(refusal);
  if (fallback && !shown.some(refusal)) shown[shown.length - 1] = fallback;
  return shown;
}

/** The external events of one driver event (none for session and delta events). */
export function toExternalEvents(
  e: DriverEvent,
  binding?: { treeId: string; turnId: string },
): ExternalEvent[] {
  switch (e.type) {
    case "notice":
      return [
        { type: "external_notice", payload: { noticeId: safeId(e.noticeId, 128), code: e.code } },
      ];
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
      if (!binding) throw Error("Missing request binding.");
      const detail = e.detail === undefined ? undefined : trimText(e.detail);
      return [
        {
          type: "external_request",
          payload: {
            requestId: safeId(e.requestId, 128),
            ...(e.purpose !== undefined && { purpose: e.purpose }),
            treeId: binding.treeId,
            turnId: binding.turnId,
            title: trimTitle(e.title),
            ...(detail !== undefined && { detail }),
            options: uniqueOptions(e.options).map((o) => ({
              id: o.id,
              answer: { decision: o.decision },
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
      if (!binding) throw Error("Missing turn binding.");
      const diagnostic =
        e.state === "failed" && e.diagnostic ? vendorDiagnostic(e.diagnostic) : undefined;
      // Only the SDK projection reaches the journal and outbox. It masks diagnostics and
      // rebuilds the pair from own numeric fields when both admission IDs are present.
      const contextWindow =
        e.state === "ended" && !e.cancelled
          ? Object.getOwnPropertyDescriptor(e, "contextWindow")?.value
          : undefined;
      return parseExternalEvents([
        {
          type: "external_turn",
          payload: {
            ...binding,
            state: e.state,
            contextWindow,
            ...(e.state === "failed" && { code: e.code ?? "other" }),
            ...(diagnostic && { diagnostic }),
          },
        },
      ]);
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

/** UTF-8 bytes of partial text one live frame carries at most (its head; the rest comes whole). */
export const DELTA_MAX_BYTES = 16 * 1024;

/** The live body of a partial text: the message's text so far, its head when it is long. */
export function deltaBody(conversationId: string, messageId: string, text: string): EventBody {
  return {
    conversationId,
    delta: { messageId: safeId(messageId, 128), text: headBytes(text, DELTA_MAX_BYTES) },
  };
}

/** The least time between two live frames of one message. */
export const DELTA_INTERVAL_MS = 300;

/**
 * Coalesces a message's partial text: the first goes out at once, later ones at most once per
 * {@link DELTA_INTERVAL_MS} per message, and only the latest text is sent (each carries the text so
 * far, so a skipped one loses nothing). What still waits is dropped once the message is complete
 * or the conversation's turn is over: the whole text arrives durably then, and a late partial
 * text would show older text after it.
 */
export class DeltaCoalescer {
  private readonly open = new Map<
    string,
    {
      conversationId: string;
      messageId: string;
      text: string;
      sentAt: number;
      timer: NodeJS.Timeout | undefined;
    }
  >();

  constructor(
    private readonly send: (body: EventBody) => void,
    private readonly intervalMs = DELTA_INTERVAL_MS,
  ) {}

  private static key(conversationId: string, messageId: string): string {
    return `${conversationId}\u0000${messageId}`;
  }

  offer(conversationId: string, messageId: string, text: string): void {
    const key = DeltaCoalescer.key(conversationId, messageId);
    let m = this.open.get(key);
    if (m === undefined) {
      m = { conversationId, messageId, text, sentAt: Number.NEGATIVE_INFINITY, timer: undefined };
      this.open.set(key, m);
    }
    m.text = text;
    if (m.timer !== undefined) return;
    const wait = m.sentAt + this.intervalMs - Date.now();
    if (wait <= 0) {
      this.flush(key);
      return;
    }
    m.timer = setTimeout(() => this.flush(key), wait);
    m.timer.unref();
  }

  private flush(key: string): void {
    const m = this.open.get(key);
    if (m === undefined) return;
    m.timer = undefined;
    m.sentAt = Date.now();
    this.send(deltaBody(m.conversationId, m.messageId, m.text));
  }

  /** Forgets the message (or, without one, every message of the conversation). */
  drop(conversationId: string, messageId?: string): void {
    for (const [key, m] of this.open) {
      if (m.conversationId !== conversationId) continue;
      if (messageId !== undefined && m.messageId !== messageId) continue;
      clearTimeout(m.timer);
      this.open.delete(key);
    }
  }

  close(): void {
    for (const m of this.open.values()) clearTimeout(m.timer);
    this.open.clear();
  }
}

export interface EventEmitterOptions {
  /** The device's event socket; undefined when the service runs without one (events are dropped). */
  socketPath: string | undefined;
  /**
   * The file queued bodies are kept in until the device has them (survives a restart). The
   * delivered cursor is kept next to it, in `<outboxFile>.cursor`, and the numbering's epoch in
   * `<outboxFile>.epoch`.
   */
  outboxFile: string;
  /** The first wait after a failed connection (default 500 ms); it doubles up to 20 times that. */
  retryMs?: number;
  /** Bodies kept for delivery at most; the oldest go first (default {@link OUTBOX_MAX}). */
  outboxMax?: number;
  /** Test seam: awaited just before a queued body is written to the socket. */
  beforeWrite?: (body: EventBody) => Promise<void>;
  log?: (message: string) => void;
}

/** Bodies kept for delivery at most; the oldest go first when the device stays away. */
export const OUTBOX_MAX = 10_000;

/**
 * Live frames (partial text) per second the whole daemon sends at most, across conversations:
 * every frame the device relays is stored on its way, so live text must stay a trickle beside
 * the durable events.
 */
export const LIVE_FRAMES_PER_SECOND = 6;

/** Delivered lines kept in the outbox file before it is rewritten without them. */
const COMPACT_AFTER = 1000;

interface Entry {
  n: number;
  body: EventBody;
  evicted?: true;
}

/**
 * Sends event frames in order over one connection to the device, from a durable queue: `emit`
 * returns once the body is on disk, and a background loop delivers it, backing off while the
 * device's event socket is unreachable.
 *
 * Every queued body gets a number `n` (kept across restarts) that goes out as its `id`, with the
 * numbering's `epoch`, so a resend after a crash is recognizable. The epoch is made when the state
 * directory has none, and made again when the cursor file cannot be read (the numbering may then
 * restart). A cursor file (written whole: tmp + rename) holds the last delivered `n`: a restart
 * resends only what follows it (at most the one frame whose cursor write was lost). The file is
 * rewritten without delivered lines once it holds a thousand of them, and the queue is capped.
 *
 * Partial text (deltas, {@link emitLive}) is a live hint, best effort: never written to the
 * outbox, sent only when the connection is up, no durable body is queued or being queued, the
 * socket is not backed up, and the daemon-wide budget ({@link LIVE_FRAMES_PER_SECOND}) has room;
 * otherwise dropped. So it never delays, reorders or crowds out a durable body.
 */
export class EventEmitter {
  private socket: Socket | undefined;
  private connecting: Promise<Socket | undefined> | undefined;
  private pending: Entry[] = [];
  private writes: Promise<void> = Promise.resolve();
  private seq = 0;
  private nextN = 1;
  // If the daemon crashed between outbox append and journal compaction, reuse that entry.
  private readonly terminal = new Set<string>();
  private recovering = false;
  resumeDelivery() {
    this.recovering = false;
    this.compactIfNeeded();
    this.kick();
  }
  private epoch = "";
  /** Lines in the outbox file, delivered ones included. */
  private fileLines = 0;
  private deliveredSinceCompact = 0;
  private capLogged = false;
  private delivering = false;
  private closed = false;
  private wake: (() => void) | undefined;
  /** Durable bodies emitted and not yet in `pending` (their outbox write is under way). */
  private appending = 0;
  /** The live budget: frames left in the current second, and when that second began. */
  private liveLeft = LIVE_FRAMES_PER_SECOND;
  private liveWindow = 0;
  /** Live frames sent and dropped (tests and logs). */
  readonly live = { sent: 0, dropped: 0 };

  constructor(private readonly opts: EventEmitterOptions) {}

  private get max(): number {
    return this.opts.outboxMax ?? OUTBOX_MAX;
  }

  private get cursorFile(): string {
    return `${this.opts.outboxFile}.cursor`;
  }

  private get epochFile(): string {
    return `${this.opts.outboxFile}.epoch`;
  }

  /** The numbering's epoch (empty before `init`). */
  get currentEpoch(): string {
    return this.epoch;
  }

  /** The kept epoch, or a new one (kept) when there is none or the numbering cannot be trusted. */
  private async loadEpoch(renew: boolean): Promise<void> {
    if (!renew) {
      try {
        const kept = (await readFile(this.epochFile, "utf8")).trim();
        if (EPOCH_RE.test(kept)) {
          this.epoch = kept;
          return;
        }
      } catch {
        // none yet: a new state directory
      }
    }
    this.epoch = randomBytes(12).toString("base64url");
    const tmp = `${this.epochFile}.tmp`;
    try {
      await writeFile(tmp, this.epoch, { mode: 0o600 });
      await rename(tmp, this.epochFile);
    } catch (e) {
      // the next start makes another epoch: receivers then accept its ids anyway
      this.opts.log?.(`event epoch not kept: ${String(e)}`);
    }
  }

  private parseOutboxLine(line: string, cursor: number): number | undefined {
    try {
      const entry = JSON.parse(line) as Entry;
      if (!Number.isSafeInteger(entry.n)) return undefined;
      const key = terminal(entry.body);
      if (key) this.terminal.add(key);
      if (entry.n > cursor) {
        if ("events" in entry.body) {
          // Protocol 8 requests have no tree or turn. Never invent a binding or
          // replay signing options. Recovery closes open requests under fresh IDs.
          entry.body.events = entry.body.events.filter(isValidOutboxEvent);
        }
        this.pending.push(entry);
      }
      return entry.n;
    } catch {
      // a torn last line is lost, never fatal
      return undefined;
    }
  }

  /** Loads what an earlier process left undelivered and starts delivering it (never waits for it). */
  async init(deferDelivery = false): Promise<void> {
    this.recovering = deferDelivery;
    if (this.opts.socketPath === undefined) return;
    let cursor = 0;
    let cursorBroken = false;
    try {
      const raw = (await readFile(this.cursorFile, "utf8")).trim();
      const n = Number(raw);
      if (/^[0-9]+$/.test(raw) && Number.isSafeInteger(n) && n > 0) cursor = n;
      else cursorBroken = true;
    } catch {
      // no cursor yet: nothing was delivered
    }
    // an unreadable cursor may restart the numbering: a new epoch keeps receivers from taking
    // the new ids for repeats
    await this.loadEpoch(cursorBroken);
    let last = cursor;
    try {
      const text = await readFile(this.opts.outboxFile, "utf8");
      for (const line of text.split("\n")) {
        if (line === "") continue;
        this.fileLines += 1;
        const n = this.parseOutboxLine(line, cursor);
        if (n !== undefined) last = Math.max(last, n);
      }
    } catch {
      // no outbox yet
    }
    this.nextN = last + 1;
    this.enforceCap();
    this.compactIfNeeded();
    await this.writes;
    this.kick();
  }

  /** Drops the oldest queued bodies over the cap, saying so once per outage. */
  private enforceCap(): void {
    let remaining = this.pending.length - this.max;
    if (remaining <= 0) return;
    this.pending = this.pending.filter((entry) => {
      if (remaining <= 0 || terminal(entry.body)) return true;
      entry.evicted = true;
      remaining--;
      return false;
    });
    if (!this.capLogged) {
      this.capLogged = true;
      this.opts.log?.(
        "event outbox is full: the oldest events are dropped until the device is back",
      );
    }
  }

  /** Queues one body durably; resolves once it is on disk, never when it is delivered. */
  emit(body: EventBody): Promise<void> {
    return this.enqueue(body);
  }

  private enqueue(body: EventBody, appended?: Entry[]): Promise<void> {
    if (this.opts.socketPath === undefined || this.closed) return Promise.resolve();
    if ("delta" in body) {
      this.emitLive(body);
      return Promise.resolve();
    }
    const n = this.nextN++;
    const entry: Entry = { n, body: { ...body, id: n, epoch: this.epoch } as EventBody };
    this.appending += 1;
    const step = this.writes.then(async () => {
      try {
        const key = terminal(body);
        if (key && this.terminal.has(key)) return;
        await appendFile(this.opts.outboxFile, `${JSON.stringify(entry)}\n`, {
          mode: 0o600,
          flush: !!key,
        });
        if (key) this.terminal.add(key);
        this.fileLines += 1;
        this.pending.push(entry);
        appended?.push(entry);
      } finally {
        this.appending -= 1;
      }
      this.enforceCap();
      this.compactIfNeeded();
      this.kick();
    });
    this.writes = step.catch((e: unknown) => this.opts.log?.(`event outbox: ${String(e)}`));
    return terminal(body) ? step : step.catch(() => undefined);
  }

  /**
   * Sends a live body (partial text) now, or drops it: never queued, never written to disk, and
   * only while nothing durable waits (see the class comment). True when it was written.
   */
  emitLive(body: EventBody): boolean {
    const sock = this.socket;
    const now = Date.now();
    if (now - this.liveWindow >= 1000) {
      this.liveWindow = now;
      this.liveLeft = LIVE_FRAMES_PER_SECOND;
    }
    if (
      this.opts.socketPath === undefined ||
      this.closed ||
      sock === undefined ||
      sock.destroyed ||
      sock.writableNeedDrain ||
      this.pending.length > 0 ||
      this.appending > 0 ||
      this.liveLeft <= 0
    ) {
      this.live.dropped += 1;
      return false;
    }
    this.liveLeft -= 1;
    this.live.sent += 1;
    sock.write(frame(++this.seq, body));
    return true;
  }

  /** The events of `conversationId` as bodies within the limits. */
  async emitEvents(conversationId: string, events: ExternalEvent[]): Promise<void> {
    for (const batch of batchEvents(events)) await this.emit({ conversationId, events: batch });
  }

  // True if every batch survived enqueue. Later eviction is possible, so the kernel
  // must still verify the committed message IDs.
  async emitMessage(conversationId: string, events: ExternalEvent[]): Promise<boolean> {
    const assistant = events.every(
      (e) => e.type === "external_message" && e.payload.role === "assistant",
    );
    const batches = batchEvents(events);
    const appended: Entry[] = [];
    for (const batch of batches) await this.enqueue({ conversationId, events: batch }, appended);
    return (
      assistant &&
      !this.closed &&
      batches.length > 0 &&
      appended.length === batches.length &&
      appended.every((entry) => !entry.evicted)
    );
  }

  private kick(): void {
    this.wake?.();
    if (this.recovering || this.delivering || this.closed || this.pending.length === 0) return;
    this.delivering = true;
    void this.deliver().finally(() => {
      this.delivering = false;
      // a body queued as the loop ended is not left waiting for the next emit
      if (this.pending.length > 0) this.kick();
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
      const entry = this.pending[0];
      if (entry === undefined) break;
      // An obsolete request may be the last entry. Consume its number in order
      // without sending an empty batch or reusing its ID after compaction.
      if (!("events" in entry.body) || entry.body.events.length > 0) {
        await this.opts.beforeWrite?.(entry.body);
        const written = await new Promise<boolean>((resolve) =>
          sock.write(frame(++this.seq, entry.body), (err) => resolve(err == null)),
        );
        if (!written) {
          this.drop(sock);
          continue;
        }
      }
      // the cap may have dropped it (and others) while it was being written: remove by identity
      const at = this.pending.indexOf(entry);
      if (at >= 0) this.pending.splice(at, 1);
      this.deliveredSinceCompact += 1;
      this.saveCursor(entry.n);
      if (this.pending.length === 0) this.capLogged = false;
      this.compactIfNeeded();
    }
  }

  private saveCursor(n: number): void {
    // written whole: a crash never leaves a torn cursor behind
    this.chain(async () => {
      const tmp = `${this.cursorFile}.tmp`;
      await writeFile(tmp, String(n), { mode: 0o600 });
      await rename(tmp, this.cursorFile);
    });
  }

  /** Rewrites the outbox file without delivered or dropped lines when that is worth it. */
  private compactIfNeeded(): void {
    if (this.recovering) return;
    const stale = this.fileLines - this.pending.length;
    if (stale <= 0) return;
    if (
      this.pending.length > 0 &&
      this.deliveredSinceCompact < COMPACT_AFTER &&
      this.fileLines <= 2 * this.max
    )
      return;
    this.deliveredSinceCompact = 0;
    this.chain(async () => {
      const lines = this.pending.map((e) => `${JSON.stringify(e)}\n`).join("");
      const tmp = `${this.opts.outboxFile}.tmp`;
      await writeFile(tmp, lines, { mode: 0o600 });
      await rename(tmp, this.opts.outboxFile);
      this.fileLines = this.pending.length;
    });
  }

  private chain(fn: () => Promise<void>): void {
    this.writes = this.writes
      .then(fn)
      .catch((e: unknown) => this.opts.log?.(`event outbox: ${String(e)}`));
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
            clearInterval(poll);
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
    await this.writes;
  }
}

function isValidOutboxEvent(event: ExternalEvent): boolean {
  if (event.type !== "external_request") return true;
  try {
    parseExternalEvents([event]);
    return true;
  } catch {
    return false;
  }
}

function frame(seq: number, body: EventBody): Uint8Array {
  return encodeServiceEventFrame({ seq, body: ENC.encode(JSON.stringify(body)) });
}
