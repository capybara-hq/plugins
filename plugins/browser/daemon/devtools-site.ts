import { createHash, randomBytes } from "node:crypto";
import type { BrowserContext, CDPSession, Locator, Page } from "playwright-core";
import { loopbackGrantHostOf } from "./loopback.js";
import {
  clipCodePoints,
  type GeolocationOverride,
  type RequestConversation,
  type SiteAccessAction,
  type SiteAccessChallenge,
  type ToolRequest,
} from "./protocol.js";

type EvalOptions = Extract<ToolRequest, { op: "evaluate" }>;
type StorageOptions = Extract<ToolRequest, { op: "storage" }>;
type Frame = Awaited<ReturnType<typeof frame>>;
interface DocumentContext {
  id: number;
  uniqueId: string;
  origin: string;
}

const MAX_TEXT = 20_000;

export class SiteAccessRefusal extends Error {
  constructor(
    message = "The page moved while checking site access. Call browser_snapshot and retry.",
    readonly challenge?: SiteAccessChallenge,
  ) {
    super(message);
  }
}

const actionText: Record<SiteAccessAction, string> = {
  evaluate: "scripts",
  "storage-read": "reading site data",
  "storage-clear": "clearing site data",
  "permission-grant": "granting clipboard read",
};

export interface SiteGrantLease {
  note: string;
  verify(): void;
}

export type RegisterSiteGrant = (verify: SiteGrantLease["verify"]) => void;

function verifySiteApproval(
  approval: RequestConversation["siteAccess"] | null,
  origin: URL | undefined,
  action: SiteAccessAction,
  detail: string,
): void {
  if (origin === undefined || approval == null || approval.origin !== origin.origin) {
    const moved = origin === undefined ? "" : ` to ${JSON.stringify(origin.origin)}`;
    throw new SiteAccessRefusal(`The page moved${moved} since the approval. Call the tool again.`);
  }
  const validSource =
    approval.source === "human" ||
    approval.source === "review-model" ||
    approval.source === "full-access";
  if (
    !validSource ||
    approval.action !== action ||
    detail.length === 0 ||
    detail.length > MAX_TEXT ||
    approval.detailSha256 !== createHash("sha256").update(detail, "utf8").digest("hex")
  ) {
    throw new SiteAccessRefusal(
      "The action or its inputs changed since approval. Call the tool again.",
    );
  }
}

function findActiveSiteGrant(
  siteGrants: RequestConversation["siteGrants"],
  origin: string,
  action: SiteAccessAction,
  now: number,
) {
  if (!Array.isArray(siteGrants) || siteGrants.length > 20) return undefined;
  return siteGrants.find((entry) => {
    if (entry?.origin !== origin || entry.action !== action || typeof entry.expiresAt !== "string")
      return false;
    const expires = Date.parse(entry.expiresAt);
    return expires > now && new Date(expires).toISOString() === entry.expiresAt;
  });
}

/** Authorize only this action and origin. Neither approvals nor grants are retained. */
export function requireSiteAccess(
  req: Pick<RequestConversation, "siteAccess" | "siteGrants">,
  origin: URL | undefined,
  action: SiteAccessAction,
  detail: string,
  register?: RegisterSiteGrant,
): SiteGrantLease | undefined {
  if (req.siteAccess !== undefined) {
    verifySiteApproval(req.siteAccess, origin, action, detail);
    return undefined;
  }
  if (origin === undefined)
    throw new SiteAccessRefusal(
      "This document has no eligible HTTP or HTTPS origin. Open a site and retry.",
    );
  if (isLoopback(origin)) return undefined;
  if (detail.length === 0)
    throw new SiteAccessRefusal("Pass a script or selection to request site approval.");
  if (detail.length > MAX_TEXT)
    throw new SiteAccessRefusal(
      "The site request is too long to approve. Pass a shorter script or selection.",
    );
  const grant = findActiveSiteGrant(req.siteGrants, origin.origin, action, Date.now());
  if (grant !== undefined) {
    const expires = Date.parse(grant.expiresAt);
    const lease: SiteGrantLease = {
      note: `Ran under this conversation's approval for ${actionText[action]} on ${JSON.stringify(origin.origin)} (until ${grant.expiresAt}).`,
      verify() {
        if (Date.now() >= expires)
          throw new SiteAccessRefusal(
            "The site approval expired. Check the site's current state before calling the tool again.",
          );
      },
    };
    register?.(lease.verify);
    return lease;
  }
  throw new SiteAccessRefusal(
    `This operation on ${JSON.stringify(origin.origin)} needs site approval. Call the tool again after approval.`,
    { action, origin: origin.origin, detail },
  );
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

export async function activeSiteDocument(cdp: CDPSession) {
  const document = await frame(cdp);
  return {
    origin: documentOrigin(document),
    async verify() {
      if (!documentUnchanged(document, await frame(cdp))) throw new SiteAccessRefusal();
    },
  };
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
  grant?: SiteGrantLease,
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
  grant?.verify();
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

function validateEvalRequest(req: EvalOptions): number {
  if (typeof req.expression !== "string" || req.expression.length > MAX_TEXT)
    throw new Error("Pass a JavaScript expression of at most 20,000 characters.");
  if (req.ref !== undefined && (typeof req.ref !== "string" || req.ref.length > 40))
    throw new Error("Pass an element ref from browser_snapshot.");
  const timeout = req.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 60_000)
    throw new Error("Pass a timeoutMs between 1000 and 60000.");
  return timeout;
}

function attachEvalListeners(cdp: CDPSession, frameId: string, logs: string[]) {
  let current: DocumentContext | undefined;
  let executing: number | undefined;
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData?.isDefault && context.auxData.frameId === frameId) current = context;
  });
  cdp.on("Runtime.executionContextDestroyed", (event) => {
    if (event.executionContextUniqueId === current?.uniqueId) current = undefined;
  });
  cdp.on("Runtime.executionContextsCleared", () => {
    current = undefined;
  });
  cdp.on("Runtime.consoleAPICalled", (event) => {
    if (event.executionContextId !== executing || logs.length >= 20) return;
    const line = event.args
      .slice(0, 10)
      .map((arg) => arg.unserializableValue ?? arg.description ?? String(arg.value))
      .join(" ");
    logs.push(`${event.type} ${quoted(line, 1_000)}`);
  });
  return {
    getCurrent: () => current,
    setExecuting: (id: number) => {
      executing = id;
    },
  };
}

async function prepareRefExpression(
  page: Page,
  ref: string,
  rawExpression: string,
  timeout: number,
  locate: (ref: string) => Promise<Locator>,
  check: () => Promise<void>,
  grant: SiteGrantLease | undefined,
): Promise<{ expression: string; cleanup: () => Promise<void> }> {
  const marker = `data-capybara-${randomBytes(12).toString("hex")}`;
  const loc = await locate(ref);
  await check();
  grant?.verify();
  const handle = await loc.elementHandle({ timeout });
  let marked = false;
  const cleanup = async () => {
    try {
      if (marked) {
        await check();
        grant?.verify();
        await handle.evaluate((el, attr) => el.removeAttribute(attr), marker);
      }
    } catch {
      // The marker belongs to the original document. Its cleanup cannot run later on
      // another document or with an expired grant.
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  };
  try {
    if ((await handle.ownerFrame()) !== page.mainFrame())
      throw new Error("Pass a ref from the main frame to browser_evaluate.");
    await check();
    grant?.verify();
    marked = true;
    await handle.evaluate((el, attr) => el.setAttribute(attr, ""), marker);
  } catch (error) {
    await cleanup();
    throw error;
  }
  const expression = `(() => {
        const el = document.querySelector(${JSON.stringify(`[${marker}]`)});
        if (!el) throw new Error("The element moved; take a new browser_snapshot and retry.");
        el.removeAttribute(${JSON.stringify(marker)});
        return new Function("el", ${JSON.stringify(rawExpression)})(el);
      })()`;
  return { expression, cleanup };
}

function handleEvaluateError(error: unknown): undefined {
  const message = error instanceof Error ? error.message : "";
  if (/terminat|timed out/i.test(message))
    throw new Error("The script timed out; retry with a shorter expression.");
  if (/context|navigat/i.test(message))
    throw new Error("The page moved while the script was running; use browser_snapshot and retry.");
  if (/returned by value|serializ|reference chain/i.test(message)) return undefined;
  throw new Error("The browser could not run the script; check the expression and retry.");
}

function formatEvaluateOutput(
  value: string,
  logs: string[],
  grantNote: string | undefined,
): string {
  const limit = MAX_TEXT - 15 - (grantNote === undefined ? 0 : grantNote.length + 1);
  const last = value.charCodeAt(limit - 1);
  const end = value.length > limit && last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
  const result = value.slice(0, end);
  const lines = [
    ...(grantNote === undefined ? [] : [grantNote]),
    `Result: ${result}${value.length > result.length ? " (cut)" : ""}`,
  ];
  for (const log of logs) {
    if (lines.join("\n").length + log.length + 1 > MAX_TEXT) break;
    lines.push(log);
  }
  return lines.join("\n");
}

export async function evaluateSite(
  ctx: BrowserContext,
  page: Page,
  req: EvalOptions,
  locate: (ref: string) => Promise<Locator>,
  register?: RegisterSiteGrant,
): Promise<string> {
  const timeout = validateEvalRequest(req);
  const cdp = await ctx.newCDPSession(page);
  const document = await frame(cdp).catch(async (error: unknown) => {
    await cdp.detach().catch(() => undefined);
    throw error;
  });
  const origin = documentOrigin(document);
  const logs: string[] = [];
  const listeners = attachEvalListeners(cdp, document.id, logs);
  let cleanup: (() => Promise<void>) | undefined;
  let grant: SiteGrantLease | undefined;
  try {
    const detail =
      req.ref === undefined
        ? req.expression
        : `Element ref ${JSON.stringify(req.ref)}\n${req.expression}`;
    grant = requireSiteAccess(req, origin, "evaluate", detail, register);
    grant?.verify();
    const check = async () => {
      if (!documentUnchanged(document, await frame(cdp))) throw new SiteAccessRefusal();
    };
    await cdp.send("Runtime.enable");
    grant?.verify();
    const context = listeners.getCurrent();
    if (context === undefined || parseOrigin(context.origin)?.origin !== origin?.origin)
      throw new SiteAccessRefusal();
    let expression = req.expression;
    if (req.ref !== undefined) {
      const prepared = await prepareRefExpression(
        page,
        req.ref,
        req.expression,
        timeout,
        locate,
        check,
        grant,
      );
      expression = prepared.expression;
      cleanup = prepared.cleanup;
    }
    if (
      !documentUnchanged(document, await frame(cdp)) ||
      listeners.getCurrent()?.uniqueId !== context.uniqueId
    )
      throw new SiteAccessRefusal();
    listeners.setExecuting(context.id);
    const deadline = Date.now() + timeout;
    grant?.verify();
    const out = await evaluateInContext(cdp, expression, context.uniqueId, timeout).catch(
      handleEvaluateError,
    );
    grant?.verify();
    if (out?.exceptionDetails !== undefined) {
      const e = out.exceptionDetails;
      throw new Error(
        `The script threw (line ${e.lineNumber + 1}): ${quoted(e.exception?.description ?? e.text, 1_000)}`,
      );
    }
    const value =
      out === undefined
        ? "(non-serializable result)"
        : await formatValue(cdp, out.result, deadline - Date.now(), grant);
    return formatEvaluateOutput(value, logs, grant?.note);
  } finally {
    await cleanup?.();
    await cdp.detach().catch(() => undefined);
    grant?.verify();
  }
}

const STORAGE_KINDS = ["cookies", "localStorage", "sessionStorage"] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

class StorageReport {
  private chars = 0;
  constructor(private readonly reserve: number) {}
  private readonly entries: string[] = [];
  private more = 0;

  add(line: string): void {
    if (
      this.entries.length >= 200 ||
      this.chars + line.length + 1 > MAX_TEXT - this.reserve - 500
    ) {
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

function validateStorageRequest(req: StorageOptions): readonly StorageKind[] {
  if (req.action !== "list" && req.action !== "clear")
    throw new Error("Pass list or clear as the browser_storage action.");
  const kinds = req.kinds ?? STORAGE_KINDS;
  if (!Array.isArray(kinds) || !kinds.every((kind) => STORAGE_KINDS.includes(kind)))
    throw new Error("Pass cookies, localStorage, or sessionStorage as storage kinds.");
  if (req.name !== undefined && typeof req.name !== "string")
    throw new Error("Pass the cookie name or storage key as text.");
  return kinds;
}

async function handleCookieStorage(
  ctx: BrowserContext,
  selected: URL,
  req: StorageOptions,
  check: () => Promise<void>,
  grant: SiteGrantLease | undefined,
  report: StorageReport,
  cleared: string[],
): Promise<void> {
  await check();
  grant?.verify();
  const cookies = (await ctx.cookies(selected.href)).filter(
    (c) => req.name === undefined || c.name === req.name,
  );
  grant?.verify();
  if (req.action === "clear") {
    for (const cookie of cookies) {
      await check();
      grant?.verify();
      await ctx.clearCookies({ domain: cookie.domain, path: cookie.path, name: cookie.name });
    }
    cleared.push(`${cookies.length} cookies`);
    return;
  }
  for (const cookie of cookies) {
    const value = cookie.httpOnly ? "(HttpOnly: value hidden)" : quoted(cookie.value, 200);
    const bytes = Buffer.byteLength(cookie.name) + Buffer.byteLength(cookie.value);
    report.add(
      `Cookie ${quoted(cookie.name, 500)} = ${value} (${quoted(cookie.domain, 300)}, path ${quoted(cookie.path, 300)}, ${cookie.expires < 0 ? "session" : `expires ${cookie.expires}`}, ${bytes} bytes, ${cookie.secure ? "Secure, " : ""}SameSite=${cookie.sameSite}).`,
    );
  }
}

async function inspectDomStorage(
  session: CDPSession,
  document: Frame,
  kind: "localStorage" | "sessionStorage",
  req: StorageOptions,
  grant: SiteGrantLease | undefined,
  report: StorageReport,
  cleared: string[],
): Promise<void> {
  grant?.verify();
  const { storageKey } = await session.send("Storage.getStorageKeyForFrame", {
    frameId: document.id,
  });
  if (!documentUnchanged(document, await frame(session))) throw new SiteAccessRefusal();
  const storageId = { storageKey, isLocalStorage: kind === "localStorage" };
  grant?.verify();
  if (req.action === "clear") {
    if (req.name === undefined) await session.send("DOMStorage.clear", { storageId });
    else await session.send("DOMStorage.removeDOMStorageItem", { storageId, key: req.name });
    cleared.push(`${kind}${req.name === undefined ? "" : ` key ${quoted(req.name, 500)}`}`);
    return;
  }
  const { entries } = await session.send("DOMStorage.getDOMStorageItems", { storageId });
  if (!documentUnchanged(document, await frame(session))) throw new SiteAccessRefusal();
  grant?.verify();
  for (const [name, value] of entries) {
    if (name !== undefined && value !== undefined && (req.name === undefined || name === req.name))
      report.add(`${kind} ${quoted(name, 500)} = ${quoted(value, 500)}`);
  }
}

function resolveStorageOrigin(req: StorageOptions, active: URL | undefined): URL | undefined {
  const selected = req.origin === undefined ? active : parseOrigin(req.origin);
  // A foreign site is eligible only while its own document is active.
  if (selected !== undefined && !isLoopback(selected) && selected.origin !== active?.origin) {
    if (req.siteAccess !== undefined) throw new SiteAccessRefusal();
    throw new SiteAccessRefusal("Open the requested site's page first, or pass a loopback origin.");
  }
  return selected;
}

async function handleDomStorage(
  cdp: CDPSession,
  doc: Frame,
  selected: URL,
  onActivePage: boolean,
  kinds: readonly StorageKind[],
  req: StorageOptions,
  grant: SiteGrantLease | undefined,
  report: StorageReport,
  cleared: string[],
  useLocalStoragePage: (
    origin: URL,
    inspect: (session: CDPSession) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  if (onActivePage) {
    for (const kind of ["localStorage", "sessionStorage"] as const) {
      if (kinds.includes(kind)) {
        await inspectDomStorage(cdp, doc, kind, req, grant, report, cleared);
      }
    }
    return;
  }
  if (!kinds.includes("localStorage")) return;
  const origin = selected.origin;
  await useLocalStoragePage(selected, async (session) => {
    const document = await frame(session);
    if (documentOrigin(document)?.origin !== origin) throw new SiteAccessRefusal();
    await inspectDomStorage(session, document, "localStorage", req, grant, report, cleared);
  });
}

export async function storageSite(
  ctx: BrowserContext,
  page: Page,
  req: StorageOptions,
  useLocalStoragePage: (
    origin: URL,
    inspect: (session: CDPSession) => Promise<void>,
  ) => Promise<void>,
  register?: RegisterSiteGrant,
): Promise<string> {
  const kinds = validateStorageRequest(req);
  const cdp = await ctx.newCDPSession(page);
  let grant: SiteGrantLease | undefined;
  try {
    const doc = await frame(cdp);
    const active = documentOrigin(doc);
    const selected = resolveStorageOrigin(req, active);
    const action = req.action === "list" ? "storage-read" : "storage-clear";
    const detail = `Kinds: ${[...new Set(kinds)].sort().join(", ")}${req.name === undefined ? "" : `\nName: ${JSON.stringify(req.name)}`}`;
    grant = requireSiteAccess(req, selected, action, detail, register);
    const grantNote = grant?.note;
    if (selected === undefined) throw new SiteAccessRefusal();
    const origin = selected.origin;
    const onActivePage = origin === active?.origin;
    const check = async () => {
      if (onActivePage && !documentUnchanged(doc, await frame(cdp))) throw new SiteAccessRefusal();
    };
    const withGrant = (text: string) => (grantNote === undefined ? text : `${grantNote}\n${text}`);
    const report = new StorageReport((grantNote?.length ?? 0) + 1);
    const cleared: string[] = [];
    if (kinds.includes("cookies")) {
      await handleCookieStorage(ctx, selected, req, check, grant, report, cleared);
    }
    await handleDomStorage(
      cdp,
      doc,
      selected,
      onActivePage,
      kinds,
      req,
      grant,
      report,
      cleared,
      useLocalStoragePage,
    );
    if (req.action === "list") {
      await check();
      return withGrant(report.format(origin));
    }
    return withGrant(
      cleared.length === 0
        ? "No matching storage kinds in this tab."
        : `Cleared ${cleared.join(", ")} for ${JSON.stringify(origin)}.`,
    );
  } finally {
    await cdp.detach().catch(() => undefined);
    grant?.verify();
  }
}
