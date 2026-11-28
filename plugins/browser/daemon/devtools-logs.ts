import type { Page, Request } from "playwright-core";
import { clipCodePoints, type ToolOp } from "./protocol.js";

const RING_SIZE = 500;
const MAX_TEXT = 20_000;
const LINE_BUDGET = MAX_TEXT - 180;
const ENTRY_TEXT = 1_000;
const URL_LENGTH = 300;

type LogOptions = { sinceSeq?: number; limit?: number };
type ConsoleOptions = Extract<ToolOp, { op: "console" }>;
type NetworkOptions = Extract<ToolOp, { op: "network" }>;

interface ConsoleEntry {
  type: string;
  text: string;
  source: string;
  line: number;
}

interface NetworkEntry {
  method: string;
  url: string;
  type: string;
  status?: number;
  ms?: number;
  bytes?: number;
  failure?: string;
  serviceWorker?: boolean;
  blocked?: boolean;
}

class Ring<T> {
  private readonly entries: { seq: number; data: T }[] = [];
  private seq = 0;

  add(data: T): void {
    const seq = ++this.seq;
    this.entries[(seq - 1) % RING_SIZE] = { seq, data };
  }

  format(
    { sinceSeq = 0, limit = 50 }: LogOptions,
    matches: (entry: T) => boolean,
    line: (entry: T) => string,
  ): string {
    const max = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 50;
    const after = Number.isSafeInteger(sinceSeq) ? Math.max(0, sinceSeq) : 0;
    const oldest = Math.max(1, this.seq - RING_SIZE + 1);
    const dropped = Math.max(0, oldest - after - 1);
    const lines: string[] = [];
    let chars = 0;
    let cut = false;
    for (let seq = this.seq; seq >= oldest && seq > after; seq--) {
      const entry = this.entries[(seq - 1) % RING_SIZE];
      if (entry === undefined || !matches(entry.data)) continue;
      const text = `#${entry.seq} ${line(entry.data)}`;
      if (lines.length >= max || chars + text.length + 1 > LINE_BUDGET) {
        cut = true;
        break;
      }
      chars += text.length + 1;
      lines.push(text);
    }
    const next = `Next: sinceSeq ${this.seq}.`;
    if (lines.length === 0) lines.push("No matching entries.");
    else lines.reverse();
    if (dropped !== 0) lines.push(`${dropped} entries dropped from the ring.`);
    if (cut) lines.push("Showing the newest entries. Use a narrower filter to see more.");
    lines.push(next);
    return lines.join("\n");
  }
}

function displayUrl(raw: string): string {
  try {
    const url = new URL(raw);
    // Preserve the query and drop HTTP authentication userinfo.
    url.username = "";
    url.password = "";
    return clipCodePoints(url.href, URL_LENGTH);
  } catch {
    return clipCodePoints(raw, URL_LENGTH);
  }
}

function includes(text: string, filter: unknown): boolean {
  return typeof filter !== "string" || text.includes(filter);
}

/** Per-tab diagnostic history. Events retain display fields only. */
export class PageLogs {
  private readonly consoleRing = new Ring<ConsoleEntry>();
  private readonly networkRing = new Ring<NetworkEntry>();
  private readonly requests = new WeakMap<Request, NetworkEntry>();

  constructor(page: Page) {
    page.on("console", (message) => {
      const source = message.location();
      this.consoleRing.add({
        type: message.type(),
        text: clipCodePoints(message.text(), ENTRY_TEXT),
        source: displayUrl(source.url),
        line: source.lineNumber + 1,
      });
    });
    page.on("pageerror", (error) => {
      this.consoleRing.add({
        type: "error",
        text: clipCodePoints(
          [error.message, ...(error.stack ?? "").split("\n").slice(1, 6)].join("\n"),
          ENTRY_TEXT,
        ),
        source: "",
        line: 0,
      });
    });
    page.on("request", (r) => {
      const entry = {
        method: clipCodePoints(r.method(), 32),
        url: displayUrl(r.url()),
        type: r.resourceType(),
      };
      this.requests.set(r, entry);
      this.networkRing.add(entry);
    });
    page.on("response", (r) => {
      const entry = this.requests.get(r.request());
      if (entry === undefined) return;
      entry.status = r.status();
      entry.serviceWorker = r.fromServiceWorker();
    });
    page.on("requestfinished", (r) => {
      const entry = this.finish(r);
      if (entry !== undefined) {
        void r.sizes().then(
          (sizes) => {
            entry.bytes = sizes.responseBodySize;
          },
          () => undefined,
        );
      }
    });
    page.on("requestfailed", (r) => {
      const entry = this.finish(r);
      if (entry !== undefined)
        entry.failure = clipCodePoints(r.failure()?.errorText ?? "Unknown network error", 120);
    });
  }

  private finish(r: Request): NetworkEntry | undefined {
    const entry = this.requests.get(r);
    const duration = r.timing().responseEnd;
    if (entry !== undefined && duration >= 0) entry.ms = Math.round(duration);
    return entry;
  }

  blocked(r: Request): void {
    const entry = this.requests.get(r);
    if (entry !== undefined) entry.blocked = true;
  }

  console(options: ConsoleOptions): string {
    return this.consoleRing.format(
      options,
      (entry) =>
        (options.level === undefined || options.level === "all" || options.level === entry.type) &&
        includes(entry.text, options.textContains),
      (entry) =>
        `${entry.type}${entry.source === "" ? "" : ` ${JSON.stringify(entry.source)}:${entry.line}`} ${JSON.stringify(entry.text)}`,
    );
  }

  network(options: NetworkOptions): string {
    return this.networkRing.format(
      options,
      (entry) =>
        includes(entry.url, options.urlContains) &&
        (!Array.isArray(options.resourceTypes) || options.resourceTypes.includes(entry.type)) &&
        (!options.failedOnly ||
          entry.failure !== undefined ||
          entry.blocked === true ||
          (entry.status ?? 0) >= 400),
      (entry) =>
        [
          entry.method,
          entry.status ?? "-",
          entry.type,
          ...(entry.ms === undefined ? [] : [`${entry.ms}ms`]),
          JSON.stringify(entry.url),
          ...(entry.bytes === undefined ? [] : [`${entry.bytes} bytes`]),
          ...(entry.serviceWorker ? ["from service worker"] : []),
          ...(entry.failure === undefined ? [] : [JSON.stringify(entry.failure)]),
          ...(entry.blocked ? ["blocked by the device's network"] : []),
        ].join(" "),
    );
  }
}
