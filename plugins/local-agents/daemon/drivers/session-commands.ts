import { randomUUID } from "node:crypto";
import { parseLocalCommandCatalogObservation } from "@capybara-hq/plugin-sdk";

/** Local observations only. Nothing in this list authorizes invocation. */
export interface SessionCommand {
  name: string;
  description?: string;
  acceptsInput?: boolean;
  hint?: string;
}

export interface SessionCommandSnapshot {
  source: "acp" | "claude";
  commands: SessionCommand[];
}

type Source = SessionCommandSnapshot["source"];
const MAX_BYTES = 32 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    Buffer.byteLength(value) <= limit &&
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
  );
}

function commandName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 97) return;
  const name = value.startsWith("/") ? value.slice(1) : value;
  if (text(name, 96) && /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(name)) return name;
}

function parseCommand(source: Source, item: unknown): SessionCommand | undefined {
  if (source === "claude") {
    const name = commandName(item);
    return name ? { name } : undefined;
  }
  if (!record(item) || !Object.hasOwn(item, "name")) return;
  const name = commandName(item.name);
  if (!name) return;
  const command: SessionCommand = { name };
  if (Object.hasOwn(item, "description")) {
    if (!text(item.description, 512)) return;
    command.description = item.description;
  }
  if (!Object.hasOwn(item, "input")) return command;
  if (item.input === null) return { ...command, acceptsInput: false };
  if (!record(item.input) || !Object.hasOwn(item.input, "hint") || !text(item.input.hint, 256))
    return;
  return { ...command, acceptsInput: true, hint: item.input.hint };
}

function parse(source: Source, list: unknown): SessionCommandSnapshot | undefined {
  if (!Array.isArray(list) || list.length > 128) return;
  const snapshot: SessionCommandSnapshot = { source, commands: [] };
  let bytes = Buffer.byteLength(JSON.stringify(snapshot));
  const seen = new Set<string>();
  for (const item of list) {
    const command = parseCommand(source, item);
    if (!command) return;
    // Include case expansions (e.g. sharp s) without changing the displayed spelling.
    const key = command.name.toLowerCase().toUpperCase().normalize();
    if (seen.has(key)) return;
    seen.add(key);
    bytes += Buffer.byteLength(JSON.stringify(command)) + (snapshot.commands.length ? 1 : 0);
    if (bytes > MAX_BYTES) return;
    snapshot.commands.push(command);
  }
  return snapshot;
}

function sessionId(value: unknown): value is string {
  return text(value, 256) && /^[A-Za-z0-9._:-]+$/.test(value);
}

/**
 * One instance per process launch, including a resume. Capture this instance in
 * callbacks so a late close cannot clear a successor using the same session ID.
 */
export class SessionCommands {
  readonly #source: Source;
  readonly #epoch: number;
  #expectedId: string | undefined;
  #confirmed = false;
  #generation = Symbol();
  #retired = false;
  #candidate: { id: string; snapshot: SessionCommandSnapshot } | undefined;

  constructor(source: Source, epoch: number, expectedId?: string) {
    this.#source = source;
    this.#epoch = epoch;
    if (
      (source !== "acp" && source !== "claude") ||
      (expectedId !== undefined && !sessionId(expectedId))
    )
      this.reset();
    else this.#expectedId = expectedId;
  }

  /** Only the successful open or a verified init can confirm a binding. */
  confirm(epoch: number, id: unknown): void {
    if (this.#retired || epoch !== this.#epoch) return;
    if (!sessionId(id) || (this.#expectedId !== undefined && id !== this.#expectedId)) {
      this.reset();
      return;
    }
    this.#expectedId = id;
    this.#generation = Symbol();
    this.#confirmed = true;
    if (this.#candidate?.id !== id) this.#candidate = undefined;
  }

  /** An early ACP list can be staged but never establishes a session. */
  observe(epoch: number, id: unknown, list: unknown): void {
    if (this.#retired || epoch !== this.#epoch || !sessionId(id)) return;
    if (this.#expectedId !== undefined && id !== this.#expectedId) return;
    if (!this.#confirmed && this.#source !== "acp") return;
    this.#generation = Symbol();
    const snapshot = parse(this.#source, list);
    this.#candidate = snapshot ? { id, snapshot } : undefined;
  }

  read(epoch: number, id: unknown): SessionCommandSnapshot | undefined {
    const candidate = this.#candidate;
    if (!this.#confirmed || epoch !== this.#epoch || !candidate || id !== candidate.id) return;
    return { source: this.#source, commands: candidate.snapshot.commands.map((c) => ({ ...c })) };
  }

  /** Even an identical report replaces the evidence for an outstanding read. */
  capture(epoch: number, id: unknown) {
    if (!this.#confirmed || epoch !== this.#epoch || id !== this.#expectedId) return;
    const generation = this.#generation;
    const snapshot = this.read(epoch, id);
    const observation = snapshot
      ? parseLocalCommandCatalogObservation({ state: "reported", ...snapshot })
      : undefined;
    return {
      observation: observation ?? ({ state: "unknown" } as const),
      revision: observation ? randomUUID() : null,
      current: () => this.#confirmed && this.#generation === generation,
    };
  }

  /** During open, an unrelated session's scope update must leave the staged list intact. */
  clearMatching(epoch: number, id: unknown): void {
    if (this.#candidate?.id === id) this.clear(epoch);
  }

  /** An equivalent scope report preserves the list but fences an in-flight read. */
  renew(epoch: number): void {
    if (epoch === this.#epoch) this.#generation = Symbol();
  }

  /** Discard observations after a scope change within the bound session. */
  clear(epoch: number): void {
    if (epoch !== this.#epoch) return;
    this.#generation = Symbol();
    this.#candidate = undefined;
  }

  /** Failed open, changed identity or exit. Late callbacks cannot revive it. */
  reset(): void {
    this.#retired = true;
    this.#confirmed = false;
    this.#candidate = undefined;
    this.#expectedId = undefined;
  }
}
