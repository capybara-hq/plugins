// Shared session state, tab registries, event bus, notes and allocation primitives.

import type { BrowserContext, Page, Request } from "playwright-core";
import type { PageLogs } from "../devtools-logs.js";
import type { WaitCondition } from "../protocol.js";
import { type Clock, systemClock } from "../state.js";
import type { TabBlocker } from "../verification.js";
import { Watches, type WatchParks } from "../watches.js";
import {
  ActionError,
  type Collector,
  clip,
  DEFAULT_DOWNLOAD_MAX_BYTES,
  DOWNLOAD_WAIT_MS,
  hrefOf,
  type LostTab,
  MAX_DIALOG_CHARS,
  MAX_UNREPORTED,
  NAVIGATION_TIMEOUT_MS,
  NO_USAGE,
  notYourTab,
  PAGE_QUERY_MS,
  REF_RE,
  type SessionEvent,
  type TabOwner,
  type TabUsage,
} from "./types.js";

export interface BrowserSessionOptions {
  tabPrefix?: string;
  canShare?: (owner: string | undefined) => boolean;
  proxy?: string | undefined;
  clock?: Clock;
  workspace?: string | undefined;
  /** Playwright's directory for downloads in progress (launch option `downloadsPath`). */
  downloadsTmp?: string | undefined;
  downloadMaxBytes?: number;
  downloadWaitMs?: number;
  /** How long a navigation may take before it is stopped (default 30 s; tests shorten it). */
  navigationTimeoutMs?: number;
  /** Who is in use, pinned or idle (DaemonState); default: nobody busy, everybody idle. */
  usage?: TabUsage;
  /** Where a pending watch's park goes (DaemonState); default: nowhere. */
  parks?: WatchParks;
  /**
   * The browser runs as one process (the headless shell): a held JS dialog stops every page,
   * so while one is held, acting requests on any tab are refused at once instead of hanging.
   */
  singleProcess?: boolean;
  /**
   * The local ports a conversation tree holds now, by its root (the daemon's copy of the
   * kernel's live loopback grants); default: none, so no tab reaches a loopback port.
   */
  loopbackPorts?: (root: string) => ReadonlySet<number> | undefined;
}

/** Shared state and low-level primitives used across all browser session domain controllers. */
export class SessionCore {
  readonly ctx: BrowserContext;
  readonly proxy: string | undefined;
  readonly clock: Clock;
  readonly navigationTimeoutMs: number;
  /** The device's workspace root (CAPYBARA_SERVICE_WORKSPACE): uploads and downloads stay in it. */
  readonly workspace: string | undefined;
  readonly downloadsTmp: string | undefined;
  readonly downloadMaxBytes: number;
  readonly downloadWaitMs: number;
  readonly tabPrefix: string;
  readonly canShare: (owner: string | undefined) => boolean;
  readonly usage: TabUsage;
  readonly singleProcess: boolean;
  readonly loopbackPorts: (root: string) => ReadonlySet<number> | undefined;
  /** Parked long waits (browser long waits spec §6.2), bound to tabs of this session. */
  readonly watches: Watches;

  readonly pages = new Map<string, Page>();
  readonly ids = new WeakMap<Page, string>();
  readonly titles = new Map<string, string>();
  readonly loadingTabs = new Set<string>();
  /**
   * Each tab's icon: the address it came from and its data URL (null: none or not usable). Kept
   * across navigations until the new page's icon is known, so the strip does not flicker.
   */
  readonly favicons = new Map<string, { url: string; data: string | null }>();
  /** Tabs showing a verification page, by tab id (cleared on every main-frame navigation). */
  readonly blockers = new Map<string, TabBlocker>();
  /** The status of each tab's current document (main-frame response), by tab id. */
  readonly docStatus = new Map<string, number>();
  readonly unreachableLocalPorts = new Map<string, number>();
  /** Each page's main-frame navigation request in flight (until it commits, fails or finishes). */
  readonly pendingNavs = new WeakMap<Page, Request>();
  readonly listeners = new Set<(e: SessionEvent) => void>();
  readonly collectors = new Set<Collector>();
  /** Notes of a conversation's pages that arrived with none of its requests in flight. */
  readonly unreported = new Map<string, string[]>();
  /** Device notes (no page: the browser build) for the next reply of any conversation. */
  readonly unreportedAll: string[] = [];
  readonly refusedPages = new WeakSet<Page>();
  nextId = 1;
  /** Each owned tab's owner (an unowned tab has no entry). */
  readonly owners = new Map<string, TabOwner>();
  /** Each conversation's active tab. */
  readonly activeOf = new Map<string, string>();
  /** A conversation's first tab being claimed or opened (shared by its callers meanwhile). */
  readonly claiming = new Map<string, Promise<Page>>();
  /** Tab allocations (claim, open, eviction) one at a time across conversations. */
  private allocChain: Promise<unknown> = Promise.resolve();
  /** Tabs being opened by the session (not yet tracked): they count toward the device cap. */
  reserved = 0;
  /**
   * Tabs whose close is under way (an idle-closed conversation's, an evicted one): no
   * conversation owns, claims, adopts or lists them any more, and the device cap leaves them out.
   */
  readonly closing = new Set<string>();
  /** When an agent request last acted on each tab (the eviction's least recently used tab). */
  readonly tabUsedAt = new Map<string, number>();
  /** When each tab went to its owner (the next active tab after a loss is the newest). */
  readonly gainedAt = new Map<string, number>();
  gainSeq = 0;
  /** Order of the conversations' last acting requests (a viewer's default shown tab). */
  readonly actedSeq = new Map<string, number>();
  actSeq = 0;
  /** Each tab's latest agent click; `seq` grows with every click (viewers flash only new ones). */
  readonly clicks = new Map<string, { x: number; y: number; seq: number }>();
  private clickSeq = 0;
  /** The restore navigation of each restored tab, until it settles (see restoredTabsOf). */
  readonly restoring = new Map<string, Promise<void>>();
  /** Pages the session closes itself (a tab close, a popup past a cap): never "lost". */
  readonly closedOnPurpose = new WeakSet<Page>();
  /** Owned tabs that closed without the session closing them, newest last (see lostTabs). */
  readonly lost: LostTab[] = [];
  readonly logs = new WeakMap<Page, PageLogs>();
  readonly storagePages = new WeakSet<Page>();
  /** Navigations the daemon itself runs on a page (goto, history, reload): their roots are trusted. */
  readonly ownNavs = new WeakMap<Page, number>();
  /** The addresses of the gotos the daemon runs on a page now (see {@link isOwnNav}). */
  readonly ownNavTargets = new WeakMap<Page, string[]>();

  constructor(ctx: BrowserContext, opts: BrowserSessionOptions) {
    this.ctx = ctx;
    this.tabPrefix = opts.tabPrefix ?? "t";
    this.canShare = opts.canShare ?? (() => true);
    this.proxy = opts.proxy;
    this.workspace = opts.workspace;
    this.downloadsTmp = opts.downloadsTmp;
    this.downloadMaxBytes = opts.downloadMaxBytes ?? DEFAULT_DOWNLOAD_MAX_BYTES;
    this.downloadWaitMs = opts.downloadWaitMs ?? DOWNLOAD_WAIT_MS;
    this.clock = opts.clock ?? systemClock;
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? NAVIGATION_TIMEOUT_MS;
    this.usage = opts.usage ?? NO_USAGE;
    this.singleProcess = opts.singleProcess === true;
    this.loopbackPorts = opts.loopbackPorts ?? (() => undefined);
    this.watches = new Watches({
      clock: this.clock,
      check: (page, c) => this.conditionHolds(page, c),
      ...(opts.parks === undefined ? {} : { parks: opts.parks }),
      onChange: () => this.emit({ type: "state" }),
    });
  }

  on(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: SessionEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e);
      } catch {
        // a viewer's failure never stops the others
      }
    }
  }

  tabIdOf(page: Page): string {
    return this.ids.get(page) ?? "";
  }

  /** The live page of a tab, if it is open (and not closing). */
  pageById(tabId: string | undefined): Page | undefined {
    const page = tabId === undefined ? undefined : this.pages.get(tabId);
    return page === undefined ||
      page.isClosed() ||
      this.storagePages.has(page) ||
      this.closing.has(tabId as string)
      ? undefined
      : page;
  }

  tabById(tabId: string | undefined): Page {
    const page = this.pageById(tabId);
    if (page === undefined) {
      throw new ActionError(
        "failed",
        `No tab ${JSON.stringify(tabId ?? "")}; list the tabs to see their ids.`,
      );
    }
    return page;
  }

  /** The conversation's own tab `tabId`; another conversation's is refused with what to do. */
  ownTab(conversationId: string, tabId: string | undefined): Page {
    const page = this.tabById(tabId);
    if (this.owners.get(tabId as string)?.owner !== conversationId)
      throw new ActionError("failed", notYourTab(tabId as string));
    return page;
  }

  /** The open tabs that are not closing, in tab order. */
  live(): [string, Page][] {
    return [...this.pages.entries()].filter(
      ([id, p]) => !p.isClosed() && !this.storagePages.has(p) && !this.closing.has(id),
    );
  }

  /** A tab's owner, if it has one. */
  ownerOf(tabId: string): TabOwner | undefined {
    return this.owners.get(tabId);
  }

  /** The owner of a page, if it has one. */
  ownerOfPage(page: Page | null | undefined): TabOwner | undefined {
    return page === null || page === undefined ? undefined : this.owners.get(this.tabIdOf(page));
  }

  /** The conversations owning a tab now. */
  owningConversations(): string[] {
    return [...new Set([...this.owners.values()].map((o) => o.owner))];
  }

  /** The conversation's tabs in tab order. */
  tabsOf(conversationId: string): string[] {
    return this.live()
      .map(([id]) => id)
      .filter((id) => this.owners.get(id)?.owner === conversationId);
  }

  /** How many tabs the conversation owns. */
  countOf(conversationId: string): number {
    return this.tabsOf(conversationId).length;
  }

  /** The conversation's active tab id, if it has a live one. */
  activeTabOf(conversationId: string): string | undefined {
    const id = this.activeOf.get(conversationId);
    return this.pageById(id) === undefined ? undefined : id;
  }

  /** The conversation's active page, if it has one (never opens a tab). */
  currentPage(conversationId: string): Page | undefined {
    return this.pageById(this.activeOf.get(conversationId));
  }

  /** The order of the conversation's last acting request (higher: later; 0: never). */
  actedOrder(conversationId: string): number {
    return this.actedSeq.get(conversationId) ?? 0;
  }

  /** The tab's latest agent click, if any. */
  lastClickOf(tabId: string | undefined): { x: number; y: number; seq: number } | undefined {
    return tabId === undefined ? undefined : this.clicks.get(tabId);
  }

  /** Whether the tab is loading a document. */
  isLoading(tabId: string | undefined): boolean {
    return tabId !== undefined && this.loadingTabs.has(tabId);
  }

  /** A denied navigation can leave an error page containing the private URL in the
   * shared profile. Do not offer that tab to other conversations, even by stale ID. */
  canTransfer(tabId: string): boolean {
    const page = this.pageById(tabId);
    return !!page && !this.refusedPages.has(page) && this.canShare(this.owners.get(tabId)?.owner);
  }

  sharingChanged(): void {
    this.emit({ type: "state" });
  }

  markClick(page: Page, x: number, y: number): void {
    this.clicks.set(this.tabIdOf(page), { x, y, seq: ++this.clickSeq });
  }

  /** Runs a tab allocation (claim, open, eviction) one at a time across conversations. */
  allocate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.allocChain.then(fn, fn);
    this.allocChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs a navigation the daemon starts on a page (its root request is trusted for auth).
   * `target`: the exact address a refused local port may ask for (a goto's address, a reload's
   * starting address); none for back and forward, which never ask.
   */
  async ownNav<T>(page: Page, fn: () => Promise<T>, target?: string): Promise<T> {
    this.ownNavs.set(page, (this.ownNavs.get(page) ?? 0) + 1);
    if (target !== undefined)
      this.ownNavTargets.set(page, [...(this.ownNavTargets.get(page) ?? []), target]);
    try {
      return await fn();
    } finally {
      this.ownNavs.set(page, Math.max(0, (this.ownNavs.get(page) ?? 1) - 1));
      if (target !== undefined) {
        const left = [...(this.ownNavTargets.get(page) ?? [])];
        left.splice(left.indexOf(target), 1);
        this.ownNavTargets.set(page, left);
      }
    }
  }

  /** A main-frame navigation the daemon runs on `page` now to exactly `rawUrl` (see ownNav). */
  isOwnNav(page: Page, rawUrl: string): boolean {
    const href = hrefOf(rawUrl);
    return (this.ownNavTargets.get(page) ?? []).some((t) => hrefOf(t) === href);
  }

  /** `value`, or `fallback` when it takes longer than {@link PAGE_QUERY_MS} (never rejects). */
  async bounded<T>(value: Promise<T>, fallback: T): Promise<T> {
    let timer: unknown;
    try {
      return await Promise.race([
        value.catch(() => fallback),
        new Promise<T>((r) => {
          timer = this.clock.schedule(() => r(fallback), PAGE_QUERY_MS);
        }),
      ]);
    } finally {
      this.clock.cancel(timer);
    }
  }

  async boundedWait(p: Promise<unknown>, ms: number): Promise<void> {
    let timer: unknown;
    await Promise.race([
      p.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((r) => {
        timer = this.clock.schedule(r, ms);
      }),
    ]);
    this.clock.cancel(timer);
  }

  /**
   * A device note (not about a page: the browser build that runs): the replies of the requests in
   * flight carry it, else the next reply of any conversation.
   */
  note(text: string): void {
    const n = clip(text, MAX_DIALOG_CHARS + 200);
    if (this.collectors.size === 0) {
      this.unreportedAll.push(n);
      if (this.unreportedAll.length > MAX_UNREPORTED) this.unreportedAll.shift();
      return;
    }
    for (const c of this.collectors) c.notes.push(n);
  }

  /**
   * A note for a conversation (about one of its pages): its requests in flight carry it, else its
   * next reply. A note of an unowned page (`undefined`) reaches nobody.
   */
  noteTo(conversationId: string | undefined, text: string): void {
    if (conversationId === undefined) return;
    // a conversation that idle closed and owns nothing has no next reply to carry it
    if (this.countOf(conversationId) === 0 && !this.usage.known(conversationId)) return;
    const n = clip(text, MAX_DIALOG_CHARS + 200);
    let delivered = false;
    for (const c of this.collectors) {
      if (c.conv !== conversationId) continue;
      c.notes.push(n);
      delivered = true;
    }
    if (delivered) return;
    const list = this.unreported.get(conversationId) ?? [];
    list.push(n);
    if (list.length > MAX_UNREPORTED) list.shift();
    this.unreported.set(conversationId, list);
  }

  async settleProbes(c: Collector): Promise<void> {
    while (c.pending.length > 0) {
      const all = c.pending.splice(0);
      await Promise.allSettled(all);
    }
  }

  /** Whether a watch's condition holds on the page now (text, ref, URL part). */
  private async conditionHolds(page: Page, c: WaitCondition): Promise<boolean> {
    if ("text" in c) return this.bounded(page.getByText(c.text).first().isVisible(), false);
    if ("ref" in c)
      return REF_RE.test(c.ref) && this.bounded(page.getByRef(c.ref).first().isVisible(), false);
    if ("urlContains" in c) return page.url().includes(c.urlContains);
    return false;
  }
}
