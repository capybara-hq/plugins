import { EXTERNAL_EVENT_LIMITS, type ExternalEvent } from "@capybara-hq/plugin-sdk";
import { toExternalEvents } from "../events.js";
import type { DriverEvent } from "../protocol.js";

type Message = Extract<DriverEvent, { type: "message" }>;
const MAX_FRAGMENTS = 50;
// Bound collision tracking across later messages independently of the first reply limit.
const MAX_TURN_IDS = 1000;

function field(object: unknown, key: PropertyKey): unknown {
  if (!object || typeof object !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor?.enumerable ? descriptor.value : undefined;
}

function recordOfSize(value: unknown, size: number): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === size
  );
}

function checkedIds(message: Message, projection: readonly ExternalEvent[]): string[] | undefined {
  const messageId = field(message, "messageId");
  const text = field(message, "text");
  if (
    field(message, "type") !== "message" ||
    typeof messageId !== "string" ||
    messageId.length > EXTERNAL_EVENT_LIMITS.idChars ||
    !messageId.trim() ||
    typeof text !== "string" ||
    Buffer.byteLength(text) > MAX_FRAGMENTS * EXTERNAL_EVENT_LIMITS.textBytes ||
    /[\uD800-\uDFFF]/u.test(text) ||
    !Array.isArray(projection) ||
    projection.length < 1 ||
    projection.length > MAX_FRAGMENTS
  )
    return undefined;

  // Matching concatenated text alone would allow a different split with the same IDs.
  // Reuse the emitter's byte boundaries, JSON escaping retries and ID normalization.
  const expected = toExternalEvents({ type: "message", messageId, text });
  if (expected.length !== projection.length) return undefined;
  const ids: string[] = [];
  for (const [index, event] of expected.entries()) {
    const emitted = field(projection, index);
    const payload = field(emitted, "payload");
    if (
      event.type !== "external_message" ||
      !recordOfSize(emitted, 2) ||
      !recordOfSize(payload, 3) ||
      field(emitted, "type") !== "external_message" ||
      field(payload, "role") !== "assistant" ||
      field(payload, "messageId") !== event.payload.messageId ||
      field(payload, "text") !== event.payload.text
    )
      return undefined;
    ids.push(event.payload.messageId);
  }
  return ids;
}

/**
 * One live, unsteered turn only. Observe every completed message in emission order,
 * with its whole projection after all batches succeed. Discard on a gap, uncertain
 * write, cancellation or restart. Never reconstruct from the journal or outbox.
 * The driver separately proves provider identity and success, including collisions
 * before the driver-local messageId was formed.
 */
export class ReplyFragments {
  private readonly seen = new Set<string>();
  private first?: { localId: string; ids: string[] };
  private closed = false;

  observe(message: Message, projection: readonly ExternalEvent[]): void {
    if (this.closed) return;
    const ids = checkedIds(message, projection);
    if (!ids || this.seen.size + ids.length > MAX_TURN_IDS) {
      this.closed = true;
      return;
    }
    for (const id of ids) {
      if (this.seen.has(id)) {
        this.closed = true;
        return;
      }
      this.seen.add(id);
    }
    if (!this.first) {
      // A separate blank message could be an omitted leading fragment.
      if (!message.text.trim()) this.closed = true;
      else this.first = { localId: message.messageId, ids };
    }
  }

  /** Consume once at settlement, using the exact driver ID before external sanitization. */
  finish(provenDriverMessageId: string | undefined): string[] | undefined {
    if (this.closed) return undefined;
    this.closed = true;
    if (this.first && this.first.localId === provenDriverMessageId) return this.first.ids;
    return undefined;
  }
}
