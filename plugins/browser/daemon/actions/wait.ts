// Short wait operations (text, ref, URL, download, navigation, sleep) and long-wait watches.

import type { Page } from "playwright-core";
import type { ToolRequest, WatchState } from "../protocol.js";
import { parseCondition } from "../watches.js";
import type { SessionCore } from "./core.js";
import type { DialogsAuthController } from "./dialogs-auth.js";
import type { FilesController } from "./files.js";
import {
  ActionError,
  DEFAULT_WAIT_MS,
  isTimeout,
  LOAD_GRACE_MS,
  MAX_WAIT_MS,
  NO_TAB_TO_WAIT_ON,
  REF_RE,
} from "./types.js";

type WaitRequest = Extract<ToolRequest, { op: "wait" }>;

function rethrowTimeout(e: unknown, message: string): never {
  if (isTimeout(e)) throw new ActionError("timeout", message);
  throw e;
}

function hasPageCondition(req: WaitRequest): boolean {
  return (
    req.text !== undefined ||
    req.ref !== undefined ||
    req.navigation === true ||
    req.urlContains !== undefined ||
    req.download === true
  );
}

function resolveWaitTimeout(raw: unknown): number {
  const asked = Number(raw);
  return Number.isFinite(asked)
    ? Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(asked)))
    : DEFAULT_WAIT_MS;
}

/** Handles `wait` operations and long-wait watch lifecycle (`watch_start`/`poll`/`end`). */
export class WaitController {
  constructor(
    private readonly core: SessionCore,
    private readonly dialogs: DialogsAuthController,
    private readonly files: FilesController,
  ) {}

  /**
   * Arms a long wait's watch on the conversation's active tab (browser long waits spec §6.2);
   * a conversation without a tab cannot be watched. Idempotent per watch id.
   */
  watchStart(req: Extract<ToolRequest, { op: "watch_start" }>): WatchState {
    const conv = req.conversationId;
    if (!this.core.watches.owns(req.watchId, conv)) return { state: "unknown" };
    const condition = parseCondition(req.condition);
    if (typeof condition === "string") throw new ActionError("failed", condition);
    if ("ref" in condition && !REF_RE.test(condition.ref))
      throw new ActionError(
        "no_such_ref",
        `${JSON.stringify(condition.ref)} is not an element ref; refs look like e12.`,
      );
    const page = this.core.currentPage(conv);
    if (page === undefined) throw new ActionError("failed", NO_TAB_TO_WAIT_ON);
    const remaining = Number(req.remainingMs);
    return this.core.watches.start({
      id: req.watchId,
      conv,
      root: req.rootConversationId,
      tabId: this.core.tabIdOf(page),
      page,
      condition,
      remainingMs: Number.isFinite(remaining) ? remaining : 0,
    });
  }

  /** A long wait's poll (its heartbeat); another conversation's watch reads as unknown. */
  watchPoll(req: Extract<ToolRequest, { op: "watch_poll" }>): WatchState {
    if (!this.core.watches.owns(req.watchId, req.conversationId)) return { state: "unknown" };
    return this.core.watches.poll(req.watchId);
  }

  /** Ends a long wait's watch, answering its last state. */
  watchEnd(req: Extract<ToolRequest, { op: "watch_end" }>): WatchState {
    if (!this.core.watches.owns(req.watchId, req.conversationId)) return { state: "unknown" };
    return this.core.watches.end(req.watchId);
  }

  async waitOp(req: WaitRequest, page: Page | undefined): Promise<{ text?: string }> {
    const timeout = resolveWaitTimeout(req.timeoutMs);
    // a page a dialog blocks changes nothing until it is answered: the reply names the dialog
    if (page !== undefined && this.dialogs.blockingDialog(page) !== undefined) return {};
    if (page === undefined) {
      if (hasPageCondition(req)) throw new ActionError("failed", NO_TAB_TO_WAIT_ON);
      await this.sleep(timeout);
      return {};
    }
    if (req.text !== undefined) return this.waitForText(page, req.text, timeout);
    if (req.ref !== undefined) return this.waitForRef(page, req.ref, timeout);
    if (req.urlContains !== undefined) return this.waitForUrl(page, req.urlContains, timeout);
    if (req.download === true) return this.waitForDownload(req.conversationId, timeout);
    if (req.navigation === true) return this.waitForNavigation(page, timeout);
    await this.sleep(timeout);
    return {};
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((r) => this.core.clock.schedule(r, ms));
  }

  private async waitForText(page: Page, text: string, timeout: number): Promise<{ text?: string }> {
    await page
      .getByText(text)
      .first()
      .waitFor({ state: "visible", timeout })
      .catch((e) =>
        rethrowTimeout(e, `${JSON.stringify(text)} did not appear within ${timeout} ms.`),
      );
    await page.waitForLoadState("load", { timeout: LOAD_GRACE_MS }).catch(() => undefined);
    return {};
  }

  private async waitForRef(page: Page, ref: string, timeout: number): Promise<{ text?: string }> {
    if (!REF_RE.test(ref))
      throw new ActionError(
        "no_such_ref",
        `${JSON.stringify(ref)} is not an element ref; refs look like e12.`,
      );
    await page
      .getByRef(ref)
      .first()
      .waitFor({ state: "visible", timeout })
      .catch((e) => rethrowTimeout(e, `Element ${ref} did not appear within ${timeout} ms.`));
    return {};
  }

  private async waitForUrl(page: Page, part: string, timeout: number): Promise<{ text?: string }> {
    await page
      .waitForURL((u) => u.href.includes(part), { timeout, waitUntil: "commit" })
      .catch((e) =>
        rethrowTimeout(e, `The URL did not contain ${JSON.stringify(part)} within ${timeout} ms.`),
      );
    return {};
  }

  private async waitForDownload(
    conversationId: string,
    timeout: number,
  ): Promise<{ text?: string }> {
    const path = await this.files.nextDownload(conversationId, timeout);
    if (path === undefined)
      throw new ActionError("timeout", `No download finished within ${timeout} ms.`);
    return { text: `Waited for the download: ${path}.` };
  }

  private async waitForNavigation(page: Page, timeout: number): Promise<{ text?: string }> {
    await page
      .waitForEvent("framenavigated", { predicate: (f) => f === page.mainFrame(), timeout })
      .catch((e) => rethrowTimeout(e, `No navigation within ${timeout} ms.`));
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    return {};
  }
}
