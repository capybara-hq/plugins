import { randomBytes } from "node:crypto";
import type { BrowserContext, CDPSession, Locator, Page } from "playwright-core";
import { loopbackGrantHostOf } from "./loopback.js";
import { clipCodePoints, type GeolocationOverride, type ToolOp } from "./protocol.js";

type EvalOptions = Extract<ToolOp, { op: "evaluate" }>;
type StorageOptions = Extract<ToolOp, { op: "storage" }>;
type Frame = Awaited<ReturnType<typeof frame>>;
interface DocumentContext {
  id: number;
  uniqueId: string;
  origin: string;
}

const MAX_TEXT = 20_000;

export class SiteAccessRefusal extends Error {
  constructor(origin?: string) {
    super(
      `This operation is available only on loopback pages${origin === undefined ? "" : `; the requested origin is ${JSON.stringify(origin)}`}. Operating on other sites needs a newer Capybara. Use browser_snapshot or browser_network to inspect the page.`,
    );
  }
}

/** Accept only an HTTP(S) origin, never an opaque scheme, userinfo, path, query or fragment. */
export function parseOrigin(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 300) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.href === `${url.origin}/`
    )
      return url;
  } catch {
    // malformed
  }
  return undefined;
}

function isLoopback(url: URL): boolean {
  return loopbackGrantHostOf(url.hostname) !== undefined;
}

async function frame(cdp: CDPSession) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  return frameTree.frame;
}

/** Check the Chromium document's security origin and exclude inherited and error documents. */
function documentOrigin(doc: Frame): URL | undefined {
  const origin = parseOrigin(doc.securityOrigin);
  if (origin === undefined || doc.unreachableUrl) return undefined;
  try {
    const url = new URL(doc.url);
    if (url.protocol === origin.protocol && url.origin === origin.origin) return origin;
  } catch {
    // no trustworthy document address
  }
  return undefined;
}

export async function activeOrigin(cdp: CDPSession): Promise<URL | undefined> {
  return documentOrigin(await frame(cdp));
}

export function geolocationFrom(value: unknown): GeolocationOverride | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { latitude, longitude, accuracy = 0 } = value as Partial<GeolocationOverride>;
  if (
    typeof latitude !== "number" ||
    !(latitude >= -90 && latitude <= 90) ||
    typeof longitude !== "number" ||
    !(longitude >= -180 && longitude <= 180) ||
    typeof accuracy !== "number" ||
    !Number.isFinite(accuracy) ||
    accuracy < 0
  )
    return undefined;
  return { latitude, longitude, accuracy };
}

function documentUnchanged(before: Frame, now: Frame): boolean {
  return (
    before.id === now.id &&
    before.loaderId === now.loaderId &&
    documentOrigin(now)?.origin === documentOrigin(before)?.origin
  );
}

function quoted(text: string, limit: number): string {
  const value = clipCodePoints(text, limit);
  return JSON.stringify(value) + (value.length < text.length ? " (cut)" : "");
}

async function evaluateInContext(
  cdp: CDPSession,
  expression: string,
  uniqueContextId: string,
  timeout: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      cdp.send("Runtime.evaluate", {
        expression,
        uniqueContextId,
        awaitPromise: true,
        returnByValue: false,
        timeout,
        silent: true,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void cdp.send("Runtime.terminateExecution").catch(() => undefined);
          reject(new Error("The script timed out; retry with a shorter expression."));
        }, timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ScriptResult = Awaited<ReturnType<typeof evaluateInContext>>["result"];

async function formatValue(
  cdp: CDPSession,
  result: ScriptResult,
  remainingMs: number,
): Promise<string> {
  if (result.unserializableValue !== undefined) return result.unserializableValue;
  if (result.type === "undefined") return "undefined";
  const description = () =>
    JSON.stringify(
      result.className === undefined
        ? clipCodePoints(result.description ?? "Non-serializable value", 1_000)
        : `[object ${result.className}]`,
    );
  if (result.subtype === "node" || result.type === "function" || result.type === "symbol")
    return description();
  if (result.objectId === undefined) return JSON.stringify(result.value) ?? description();
  // Serialize the original object in its own execution context and cap the text before it
  // crosses CDP. A cyclic object or an object whose serializer throws gets a description.
  try {
    const serialized = await cdp.send(
      "Runtime.callFunctionOn",
      {
        objectId: result.objectId,
        functionDeclaration: `function () { return JSON.stringify(this)?.slice(0, ${MAX_TEXT}); }`,
        returnByValue: true,
        silent: true,
      },
      { timeout: Math.max(1, remainingMs) },
    );
    const value: unknown = serialized.result.value;
    return typeof value === "string" ? value : description();
  } catch (error) {
    if (error instanceof Error && /timed out|timeout/i.test(error.message)) {
      void cdp.send("Runtime.terminateExecution").catch(() => undefined);
      throw new Error("The script result timed out; retry with a smaller result.");
    }
    return description();
  }
}

export async function evaluateLoopback(
  ctx: BrowserContext,
  page: Page,
  req: EvalOptions,
  locate: (ref: string) => Promise<Locator>,
): Promise<string> {
  if (typeof req.expression !== "string" || req.expression.length > MAX_TEXT)
    throw new Error("Pass a JavaScript expression of at most 20,000 characters.");
  const timeout = req.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 60_000)
    throw new Error("Pass a timeoutMs between 1000 and 60000.");
  const cdp = await ctx.newCDPSession(page);
  const document = await frame(cdp).catch(async (error: unknown) => {
    await cdp.detach().catch(() => undefined);
    throw error;
  });
  const origin = documentOrigin(document);
  const logs: string[] = [];
  let current: DocumentContext | undefined;
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData?.isDefault && context.auxData.frameId === document.id) current = context;
  });
  cdp.on("Runtime.executionContextDestroyed", (event) => {
    if (event.executionContextUniqueId === current?.uniqueId) current = undefined;
  });
  cdp.on("Runtime.executionContextsCleared", () => {
    current = undefined;
  });
  let executing: number | undefined;
  cdp.on("Runtime.consoleAPICalled", (event) => {
    if (event.executionContextId !== executing || logs.length >= 20) return;
    const line = event.args
      .slice(0, 10)
      .map((arg) => arg.unserializableValue ?? arg.description ?? String(arg.value))
      .join(" ");
    logs.push(`${event.type} ${quoted(line, 1_000)}`);
  });
  const marker = `data-capybara-${randomBytes(12).toString("hex")}`;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    if (origin === undefined || !isLoopback(origin)) throw new SiteAccessRefusal(origin?.origin);
    await cdp.send("Runtime.enable");
    const context = current;
    if (context === undefined || parseOrigin(context.origin)?.origin !== origin.origin)
      throw new SiteAccessRefusal();
    let expression = req.expression;
    if (req.ref !== undefined) {
      const loc = await locate(req.ref);
      const handle = await loc.elementHandle({ timeout });
      cleanup = async () => {
        await handle
          .evaluate((el, attr) => el.removeAttribute(attr), marker)
          .catch(() => undefined);
        await handle.dispose().catch(() => undefined);
      };
      if ((await handle.ownerFrame()) !== page.mainFrame())
        throw new Error("Pass a ref from the main frame to browser_evaluate.");
      await handle.evaluate((el, attr) => el.setAttribute(attr, ""), marker);
      expression = `(() => {
        const el = document.querySelector(${JSON.stringify(`[${marker}]`)});
        if (!el) throw new Error("The element moved; take a new browser_snapshot and retry.");
        el.removeAttribute(${JSON.stringify(marker)});
        return new Function("el", ${JSON.stringify(expression)})(el);
      })()`;
    }
    if (!documentUnchanged(document, await frame(cdp)) || current?.uniqueId !== context.uniqueId)
      throw new SiteAccessRefusal();
    executing = context.id;
    const deadline = Date.now() + timeout;
    const out = await evaluateInContext(cdp, expression, context.uniqueId, timeout).catch(
      (error: unknown) => {
        const message = error instanceof Error ? error.message : "";
        if (/terminat|timed out/i.test(message))
          throw new Error("The script timed out; retry with a shorter expression.");
        if (/context|navigat/i.test(message))
          throw new Error(
            "The page moved while the script was running; use browser_snapshot and retry.",
          );
        if (/returned by value|serializ|reference chain/i.test(message)) return undefined;
        throw new Error("The browser could not run the script; check the expression and retry.");
      },
    );
    if (out?.exceptionDetails !== undefined) {
      const e = out.exceptionDetails;
      throw new Error(
        `The script threw (line ${e.lineNumber + 1}): ${quoted(e.exception?.description ?? e.text, 1_000)}`,
      );
    }
    const value =
      out === undefined
        ? "(non-serializable result)"
        : await formatValue(cdp, out.result, deadline - Date.now());
    const limit = MAX_TEXT - 15;
    const last = value.charCodeAt(limit - 1);
    const end = value.length > limit && last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
    const result = value.slice(0, end);
    const lines = [`Result: ${result}${value.length > result.length ? " (cut)" : ""}`];
    for (const log of logs) {
      if (lines.join("\n").length + log.length + 1 > MAX_TEXT) break;
      lines.push(log);
    }
    return lines.join("\n");
  } finally {
    await cleanup?.();
    await cdp.detach().catch(() => undefined);
  }
}

const STORAGE_KINDS = ["cookies", "localStorage", "sessionStorage"] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

class StorageReport {
  private chars = 0;
  private readonly entries: string[] = [];
  private more = 0;

  add(line: string): void {
    if (this.entries.length >= 200 || this.chars + line.length + 1 > MAX_TEXT - 500) {
      this.more++;
      return;
    }
    this.entries.push(line);
    this.chars += line.length + 1;
  }

  format(origin: string): string {
    return [
      `Stored data for ${JSON.stringify(origin)}:`,
      ...(this.entries.length === 0 ? ["No matching entries."] : this.entries),
      ...(this.more === 0
        ? []
        : [`${this.more} more entries; use name or kinds to narrow the list.`]),
    ].join("\n");
  }
}

export async function storageLoopback(
  ctx: BrowserContext,
  page: Page,
  req: StorageOptions,
  useLocalStoragePage: (
    origin: URL,
    inspect: (session: CDPSession) => Promise<void>,
  ) => Promise<void>,
): Promise<string> {
  if (req.action !== "list" && req.action !== "clear")
    throw new Error("Pass list or clear as the browser_storage action.");
  const kinds = req.kinds ?? STORAGE_KINDS;
  if (!Array.isArray(kinds) || !kinds.every((kind) => STORAGE_KINDS.includes(kind)))
    throw new Error("Pass cookies, localStorage, or sessionStorage as storage kinds.");
  if (req.name !== undefined && typeof req.name !== "string")
    throw new Error("Pass the cookie name or storage key as text.");
  const cdp = await ctx.newCDPSession(page);
  try {
    const doc = await frame(cdp);
    const active = documentOrigin(doc);
    const selected = req.origin === undefined ? active : parseOrigin(req.origin);
    if (selected === undefined || !isLoopback(selected))
      throw new SiteAccessRefusal(selected?.origin);
    const origin = selected.origin;
    const onActivePage = origin === active?.origin;
    const check = async () => {
      if (onActivePage && !documentUnchanged(doc, await frame(cdp))) throw new SiteAccessRefusal();
    };
    const report = new StorageReport();
    const cleared: string[] = [];
    if (kinds.includes("cookies")) {
      await check();
      const cookies = (await ctx.cookies(selected.href)).filter(
        (c) => req.name === undefined || c.name === req.name,
      );
      if (req.action === "clear") {
        for (const cookie of cookies) {
          await check();
          await ctx.clearCookies({ domain: cookie.domain, path: cookie.path, name: cookie.name });
        }
        cleared.push(`${cookies.length} cookies`);
      } else {
        for (const cookie of cookies) {
          const value = cookie.httpOnly ? "(HttpOnly: value hidden)" : quoted(cookie.value, 200);
          const bytes = Buffer.byteLength(cookie.name) + Buffer.byteLength(cookie.value);
          report.add(
            `Cookie ${quoted(cookie.name, 500)} = ${value} (${quoted(cookie.domain, 300)}, path ${quoted(cookie.path, 300)}, ${cookie.expires < 0 ? "session" : `expires ${cookie.expires}`}, ${bytes} bytes, ${cookie.secure ? "Secure, " : ""}SameSite=${cookie.sameSite}).`,
          );
        }
      }
    }
    const inspect = async (
      session: CDPSession,
      document: Frame,
      kind: "localStorage" | "sessionStorage",
    ) => {
      const { storageKey } = await session.send("Storage.getStorageKeyForFrame", {
        frameId: document.id,
      });
      if (!documentUnchanged(document, await frame(session))) throw new SiteAccessRefusal();
      const storageId = { storageKey, isLocalStorage: kind === "localStorage" };
      if (req.action === "clear") {
        if (req.name === undefined) await session.send("DOMStorage.clear", { storageId });
        else await session.send("DOMStorage.removeDOMStorageItem", { storageId, key: req.name });
        cleared.push(`${kind}${req.name === undefined ? "" : ` key ${quoted(req.name, 500)}`}`);
        return;
      }
      const { entries } = await session.send("DOMStorage.getDOMStorageItems", { storageId });
      if (!documentUnchanged(document, await frame(session))) throw new SiteAccessRefusal();
      for (const [name, value] of entries) {
        if (
          name !== undefined &&
          value !== undefined &&
          (req.name === undefined || name === req.name)
        )
          report.add(`${kind} ${quoted(name, 500)} = ${quoted(value, 500)}`);
      }
    };
    if (onActivePage) {
      for (const kind of ["localStorage", "sessionStorage"] as const) {
        if (kinds.includes(kind)) await inspect(cdp, doc, kind);
      }
    } else if (kinds.includes("localStorage")) {
      await useLocalStoragePage(selected, async (session) => {
        const document = await frame(session);
        if (documentOrigin(document)?.origin !== origin) throw new SiteAccessRefusal();
        await inspect(session, document, "localStorage");
      });
    }
    if (req.action === "list") {
      await check();
      return report.format(origin);
    }
    return cleared.length === 0
      ? "No matching storage kinds in this tab."
      : `Cleared ${cleared.join(", ")} for ${JSON.stringify(origin)}.`;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
