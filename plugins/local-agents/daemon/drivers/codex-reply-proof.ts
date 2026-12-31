import { createHash, type Hash } from "node:crypto";
import { safeId } from "../events.js";

type Json = Record<string, unknown>;

function record(value: unknown): value is Json {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim() !== "";
}

function clean(value: Json): boolean {
  return (
    value.error == null &&
    value.incompleteDetails == null &&
    ["incomplete", "truncated", "partial", "willRetry", "cancelled", "canceled"].every(
      (key) => !(key in value) || value[key] === false,
    )
  );
}

function matches(value: Json, threadId: string, turnId: string): boolean {
  return (
    clean(value) &&
    (!("threadId" in value) || value.threadId === threadId) &&
    (!("rootTurnId" in value) || value.rootTurnId === turnId) &&
    (!("turnId" in value) || value.turnId === turnId)
  );
}

function validTurn(
  value: unknown,
  threadId: string,
  status: string,
): value is Json & { id: string } {
  return (
    record(value) &&
    identifier(value.id) &&
    value.status === status &&
    (!("itemsView" in value) || value.rootTurnId === value.id) &&
    matches(value, threadId, value.id) &&
    (status === "completed" ||
      ((!("itemsView" in value) || value.itemsView === "notLoaded") &&
        (!("items" in value) || (Array.isArray(value.items) && value.items.length === 0))))
  );
}

/** Acknowledgements may omit redundant IDs but must never contradict the live thread. */
export function matchesNativeTurn(value: unknown, threadId: string | undefined, status: string) {
  return (
    !!threadId &&
    record(value) &&
    validTurn(value.turn, threadId, status) &&
    matches(value, threadId, value.turn.id)
  );
}

interface Item {
  raw: string;
  type: string;
  completed: boolean;
  digest?: string;
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("hex");
}

// A summary omits the user input. It must still agree with the complete
// sequence of observed assistant messages, including blank messages.
function agrees(
  turn: Json & { id: string },
  session: string,
  items: Item[],
  summaryExpected: boolean,
): boolean {
  const summary = turn.items;
  if (
    !summaryExpected &&
    !("itemsView" in turn) &&
    (!("items" in turn) || (Array.isArray(summary) && summary.length === 0))
  )
    return true;
  if (!summaryExpected || !Array.isArray(summary) || turn.itemsView !== "summary") return false;
  const replies = items.filter((item) => item.type === "agentMessage");
  if (summary.length !== replies.length) return false;
  return replies.every(({ raw, digest: expected }, index) => {
    const item = summary[index];
    return (
      record(item) &&
      matches(item, session, turn.id) &&
      item.type === "agentMessage" &&
      item.id === raw &&
      typeof item.text === "string" &&
      (!("status" in item) || item.status === "completed") &&
      digest(item.text) === expected
    );
  });
}

/**
 * One instance for the original launch's first turn only. Construct after thread/start,
 * before turn/start, passing the exact text sent in that request.
 * Feed its synchronous RPC acknowledgment and every notification
 * from the same live peer and epoch, before normal handling. Pass the current session
 * each time. The caller owns peer/epoch checks and must discard on any delivery gap,
 * abort, cancel, reset or retry and BEFORE sending a steer, even if later refused.
 *
 * Take once in the original terminal callback. Never reuse on resume or replay.
 * The result still needs proof of actual visible emission, complete ordered fragments
 * and collision checks after splitting. It cannot itself authorize a terminal assertion.
 */
export class CodexReplyProof {
  private readonly items = new Map<string, Item>();
  private turnId?: string;
  private summaryExpected = false;
  private user: Item | undefined;
  private inputDigest: string | undefined;
  private announced?: string;
  private first: string | undefined;
  private pending: string | undefined;
  private deltas: Hash | undefined;
  private completed = false;
  private discarded = false;

  constructor(
    private readonly threadId: string | undefined,
    private readonly nonce: string,
    text: string,
  ) {
    if (!identifier(threadId) || !identifier(nonce) || typeof text !== "string" || !text.trim()) {
      this.discard();
      return;
    }
    this.inputDigest = digest(text);
  }

  discard(): void {
    this.discarded = true;
    this.items.clear();
    this.user = undefined;
    this.inputDigest = undefined;
    this.deltas = undefined;
    this.first = undefined;
    this.pending = undefined;
  }

  acknowledge(response: unknown, session: string | undefined): void {
    if (this.discarded) return;
    if (
      this.turnId ||
      !session ||
      session !== this.threadId ||
      !record(response) ||
      !validTurn(response.turn, session, "inProgress") ||
      !matches(response, session, response.turn.id) ||
      (this.announced && this.announced !== response.turn.id)
    ) {
      this.discard();
      return;
    }
    this.turnId = response.turn.id;
    this.summaryExpected ||= response.turn.itemsView === "notLoaded";
  }

  observe(method: string, params: unknown, session: string | undefined): void {
    if (this.discarded) return;
    if (!session || session !== this.threadId || this.completed || method === "error") {
      this.discard();
      return;
    }
    if (method === "turn/started") {
      if (
        this.announced ||
        this.items.size > 0 ||
        !record(params) ||
        params.threadId !== session ||
        !validTurn(params.turn, session, "inProgress") ||
        !matches(params, session, params.turn.id) ||
        (this.turnId && this.turnId !== params.turn.id)
      ) {
        this.discard();
        return;
      }
      this.announced = params.turn.id;
      this.summaryExpected ||= params.turn.itemsView === "notLoaded";
      return;
    }
    if (
      method !== "turn/completed" &&
      method !== "item/started" &&
      method !== "item/completed" &&
      method !== "item/agentMessage/delta"
    )
      return;
    if (
      !this.turnId ||
      !record(params) ||
      params.threadId !== session ||
      !matches(params, session, this.turnId)
    ) {
      this.discard();
      return;
    }
    if (method === "turn/completed") {
      const items = Array.from(this.items.values());
      if (
        !validTurn(params.turn, session, "completed") ||
        params.turn.id !== this.turnId ||
        items.some((item) => !item.completed) ||
        !agrees(params.turn, session, items, this.summaryExpected) ||
        !this.first
      ) {
        this.discard();
        return;
      }
      this.completed = true;
      return;
    }
    if (params.turnId !== this.turnId) {
      this.discard();
      return;
    }
    const delta = method === "item/agentMessage/delta";
    const item = delta ? { id: params.itemId, type: "agentMessage" } : params.item;
    if (
      !record(item) ||
      !identifier(item.id) ||
      !identifier(item.type) ||
      ("itemId" in params && params.itemId !== item.id) ||
      !matches(item, session, this.turnId)
    ) {
      this.discard();
      return;
    }
    this.track(method, item.id, item.type, item, params.delta);
  }

  private track(method: string, raw: string, type: string, item: Json, delta: unknown): void {
    // Match CodexDriver.itemId and messageEvents. The projection layer alone
    // knows the final suffixed fragment IDs. Never infer those from a string.
    const id = safeId(`${this.nonce}-${raw}`, 128);
    const key = safeId(id);
    let entry = this.items.get(key);
    if (!entry) {
      if (this.items.size >= 256) {
        this.discard();
        return;
      }
      entry = { raw, type, completed: false };
      this.items.set(key, entry);
    } else if (
      entry.raw !== raw ||
      entry.type !== type ||
      entry.completed ||
      method === "item/started"
    ) {
      this.discard();
      return;
    }
    entry.completed = method === "item/completed";
    if (type !== "userMessage" && type !== "agentMessage") return;
    const expectedStatus = entry.completed ? "completed" : "inProgress";
    if ("status" in item && item.status !== expectedStatus) {
      this.discard();
      return;
    }
    if (type === "userMessage") {
      this.input(item, entry);
      return;
    }
    if ((this.summaryExpected || this.user) && !this.user?.completed) {
      this.discard();
      return;
    }
    if (this.pending && this.pending !== id) {
      this.discard();
      return;
    }
    this.message(method, id, item, delta, entry);
  }

  private input(item: Json, entry: Item): void {
    const content = item.content;
    if (
      (this.user && this.user !== entry) ||
      this.pending ||
      this.first ||
      !Array.isArray(content) ||
      content.length !== 1 ||
      !record(content[0]) ||
      content[0].type !== "text" ||
      typeof content[0].text !== "string" ||
      digest(content[0].text) !== this.inputDigest
    ) {
      this.discard();
      return;
    }
    this.user = entry;
  }

  private message(method: string, id: string, item: Json, delta: unknown, entry: Item): void {
    this.pending = id;
    if (method === "item/started") {
      if ("text" in item && typeof item.text !== "string") this.discard();
      else if (typeof item.text === "string" && item.text) entry.digest = digest(item.text);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (typeof delta !== "string") {
        this.discard();
        return;
      }
      // Compare even split surrogate pairs without retaining the text.
      this.deltas ??= createHash("sha256");
      this.deltas.update(delta, "utf16le");
      return;
    }
    if (typeof item.text !== "string") {
      this.discard();
      return;
    }
    const completed = digest(item.text);
    if (
      (entry.digest && entry.digest !== completed) ||
      (this.deltas && this.deltas.digest("hex") !== completed)
    ) {
      this.discard();
      return;
    }
    entry.digest = completed;
    this.deltas = undefined;
    this.pending = undefined;
    if (item.text.trim() !== "") this.first ??= id;
  }

  take(session: string | undefined): string | undefined {
    const result = this.completed && session === this.threadId ? this.first : undefined;
    this.discard();
    return result;
  }
}
