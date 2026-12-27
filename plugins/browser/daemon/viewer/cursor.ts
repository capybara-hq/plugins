// Off-chain CSS cursor resolution for a viewer's attached page.

import type { CDPSession, Page } from "playwright-core";
import type { BrowserSession } from "../actions.js";
import { CursorResolver } from "../cursor.js";
import type { ViewerCursor, ViewerOut } from "../protocol.js";
import type { Clock } from "../state.js";
import { CURSOR_TIMEOUT_MS } from "./types.js";

export interface CursorTrackerDeps {
  browser: BrowserSession;
  clock: Clock;
  isDriving(): boolean;
  controlEpoch(): number;
  attachedPage(): Page | undefined;
  shownPage(): Page | undefined;
  send(m: ViewerOut): void;
}

/**
 * Resolves the page's cursor under the pointer off the input chain, keeping the newest wanted
 * position until a lookup completes on the current resolver.
 */
export class ViewerCursorTracker {
  /** The cursor last sent (reset when control returns to the agent). */
  private cursor: ViewerCursor | undefined;
  /** Resolves cursors on the attached page (off the input chain, see {@link want}). */
  private cursorResolver: CursorResolver | undefined;
  /** The newest pointer position whose cursor is wanted; one resolution runs at a time. */
  private cursorPoint: { page: Page; x: number; y: number; controlEpoch: number } | undefined;
  /** The resolver a resolution loop runs for (one loop per resolver, one lookup at a time). */
  private cursorLoop: CursorResolver | undefined;

  constructor(private readonly deps: CursorTrackerDeps) {}

  attach(page: Page, cdp: CDPSession): void {
    this.cursorResolver = new CursorResolver(this.deps.browser.context, page, cdp);
    this.resolve();
  }

  detach(): void {
    this.cursorResolver?.dispose();
    this.cursorResolver = undefined;
  }

  reset(): void {
    this.cursor = undefined;
    this.cursorPoint = undefined;
  }

  clearPoint(): void {
    this.cursorPoint = undefined;
  }

  /** Resolves the cursor off the input chain, keeping the point until its resolver finishes. */
  want(page: Page, x: number, y: number, controlEpoch: number): void {
    if (
      !this.deps.isDriving() ||
      controlEpoch !== this.deps.controlEpoch() ||
      page !== this.deps.shownPage()
    )
      return;
    this.cursorPoint = { page, x, y, controlEpoch };
    this.resolve();
  }

  private resolve(): void {
    const resolver = this.cursorResolver;
    const page = this.deps.attachedPage();
    if (resolver === undefined || this.cursorLoop === resolver || page !== this.deps.shownPage())
      return;
    this.cursorLoop = resolver;
    void this.runLoop(resolver, page);
  }

  private async runLoop(resolver: CursorResolver, page: Page | undefined): Promise<void> {
    try {
      while (this.deps.isDriving() && this.cursorResolver === resolver) {
        const p = this.cursorPoint;
        if (p === undefined || p.page !== page || p.controlEpoch !== this.deps.controlEpoch())
          return;
        const started = this.deps.clock.now();
        const cursor = await resolver.at(p.x, p.y).catch(() => undefined);
        // A replacement resolver owns the position now, even when the page stayed the same.
        if (this.cursorResolver !== resolver || page !== this.deps.shownPage()) return;
        if (this.cursorPoint !== p || p.controlEpoch !== this.deps.controlEpoch()) continue;
        this.cursorPoint = undefined;
        if (cursor === undefined || this.deps.clock.now() - started > CURSOR_TIMEOUT_MS) continue;
        if (cursor === this.cursor || !this.deps.isDriving()) continue;
        this.cursor = cursor;
        this.deps.send({ t: "cursor", cursor });
      }
    } finally {
      if (this.cursorLoop === resolver) this.cursorLoop = undefined;
    }
  }
}
