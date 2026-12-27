// Tab ownership, allocation, eviction, adoption, restoration, closing and browser_tabs operations.

import { randomBytes } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import {
  type BrowserViewport,
  EVICT_MIN_IDLE_MS,
  MAX_TABS,
  MAX_TABS_PER_CONVERSATION,
  type ToolRequest,
} from "../protocol.js";
import type { ViewportController } from "./capture.js";
import type { SessionCore } from "./core.js";
import type { NavigationController } from "./navigation.js";
import {
  ACTION_TIMEOUT_MS,
  ActionError,
  bareUrl,
  CONVERSATION_CAP_MESSAGE,
  clip,
  deviceCapMessage,
  isStartBlank,
  LOST_TAB_WINDOW_MS,
  type LostTab,
  MAX_TITLE_CHARS,
  MAX_URL_CHARS,
  normalizeUrl,
  OTHER_TITLE_CHARS,
  RESTORE_NAV_WAIT_MS,
  type TabInfo,
  type TabOwner,
  tabEvicted,
  tabInUse,
  tabMoved,
} from "./types.js";

/** Manages tab allocation, ownership, eviction, adoption, restoration and tab tool operations. */
export class TabsController {
  constructor(
    private readonly core: SessionCore,
    private readonly viewport: ViewportController,
    private readonly navigation: NavigationController,
    private readonly trackPage: (page: Page) => void,
    private readonly readPageInfo: (
      page: Page,
    ) => Promise<{ url: string; title: string; tabId: string; viewport?: BrowserViewport }>,
    private readonly clearQueue: (conversationId: string) => void,
  ) {}

  tabs(): (TabInfo & { owner?: string; root?: string; active: boolean })[] {
    return this.core.live().map(([id, p]) => {
      const blocker = this.core.blockers.get(id);
      const icon = this.core.favicons.get(id)?.data;
      const o = this.core.owners.get(id);
      const port = this.core.unreachableLocalPorts.get(id);
      return {
        id,
        title: clip(this.core.titles.get(id) ?? "", MAX_TITLE_CHARS),
        url: clip(p.url(), MAX_URL_CHARS),
        active: o !== undefined && this.core.activeOf.get(o.owner) === id,
        ...(o === undefined ? {} : { owner: o.owner, root: o.root }),
        ...(blocker === undefined ? {} : { blocker }),
        ...(port !== undefined && o !== undefined && this.core.loopbackPorts(o.root)?.has(port)
          ? { unreachableLocalPort: port }
          : {}),
        ...(icon === undefined || icon === null ? {} : { favicon: icon }),
        ...(this.core.loadingTabs.has(id) ? { loading: true as const } : {}),
      };
    });
  }

  /**
   * The owned http(s) tabs that closed without the session closing them in the last
   * {@link LOST_TAB_WINDOW_MS}, in the order they closed: after a crash, the tabs the browser had.
   */
  lostTabs(): LostTab[] {
    const since = this.core.clock.now() - LOST_TAB_WINDOW_MS;
    return this.core.lost.filter((t) => t.at >= since).map((t) => ({ ...t }));
  }

  /** Closes a tab on purpose (the agent's or a viewer's close). */
  async closeTab(page: Page): Promise<void> {
    this.core.closedOnPurpose.add(page);
    await this.keepAPage();
    await page.close();
  }

  /**
   * Opens an unowned blank tab when every page is closing on purpose: Chromium is never left
   * without a window. A desktop Chromium exits when its last window closes (outside macOS), and
   * closing a window is where upstream crashes were seen (plugins#307); the daemon can only take
   * such an exit for a crash: a relaunch, and every viewer's stream cut, so the panel reconnects
   * instead of showing its empty tree. The blank tab is the start's kind ({@link isStartBlank}):
   * no list shows it, and the next tab a conversation needs claims it.
   */
  private async keepAPage(): Promise<void> {
    if (this.core.live().some(([, p]) => !this.core.closedOnPurpose.has(p))) return;
    try {
      this.trackPage(await this.core.ctx.newPage());
    } catch {
      // the browser is going away anyway (a stop, a crash): its close handling takes over
    }
  }

  /** Makes a tab the conversation's active tab (it must own it). */
  setActive(conversationId: string, tabId: string): void {
    if (this.core.owners.get(tabId)?.owner !== conversationId) return;
    if (this.core.activeOf.get(conversationId) === tabId) return;
    this.core.activeOf.set(conversationId, tabId);
    this.core.emit({ type: "active", conversationId });
    this.core.emit({ type: "state" });
  }

  /** Gives a tab to a conversation (owner and root); the previous owner's active moves on. */
  private assign(tabId: string, to: TabOwner): TabOwner | undefined {
    const before = this.core.owners.get(tabId);
    this.core.owners.set(tabId, to);
    const page = this.core.pageById(tabId);
    if (page !== undefined) this.viewport.refreshViewport(page);
    this.core.gainedAt.set(tabId, ++this.core.gainSeq);
    if (before !== undefined && before.owner !== to.owner) this.activeMovedOff(before.owner, tabId);
    return before;
  }

  /**
   * A conversation lost its tab `tabId` (closed or moved): when it was its active tab, the active
   * tab becomes its most recently opened remaining tab, or none.
   */
  activeMovedOff(conversationId: string, tabId: string): void {
    if (this.core.activeOf.get(conversationId) !== tabId) return;
    const next = this.newestTabOf(conversationId, tabId);
    if (next === undefined) this.core.activeOf.delete(conversationId);
    else this.core.activeOf.set(conversationId, next);
    this.core.emit({ type: "active", conversationId });
  }

  /**
   * The conversation's tab it gained last (opened, claimed, adopted or restored), besides
   * `except`.
   */
  private newestTabOf(conversationId: string, except?: string): string | undefined {
    let best: string | undefined;
    for (const id of this.core.tabsOf(conversationId)) {
      if (id === except) continue;
      if (
        best === undefined ||
        (this.core.gainedAt.get(id) ?? 0) > (this.core.gainedAt.get(best) ?? 0)
      )
        best = id;
    }
    return best;
  }

  /**
   * The page an acting request of the conversation acts on: its active tab; with no live tab, an
   * unowned tab it claims, else a new tab (subject to the caps). Callers that find no tab at the
   * same time share one claim, so the conversation gets exactly one tab.
   */
  async pageFor(conversationId: string, root: string): Promise<Page> {
    const cur = this.core.currentPage(conversationId);
    if (cur !== undefined) return cur;
    const own = this.newestTabOf(conversationId);
    if (own !== undefined) {
      this.setActive(conversationId, own);
      const page = this.core.pageById(own);
      if (page !== undefined) return page;
    }
    let claim = this.core.claiming.get(conversationId);
    if (claim === undefined) {
      claim = this.core
        .allocate(async () => {
          // an adopt beside the queue may have given the conversation a tab meanwhile
          const now =
            this.core.currentPage(conversationId) ??
            this.core.pageById(this.newestTabOf(conversationId));
          if (now !== undefined) {
            this.setActive(conversationId, this.core.tabIdOf(now));
            return now;
          }
          // only the start's blank tab: another unowned tab may show a former owner's page
          const unowned = this.core
            .live()
            .find(
              ([id, p]) =>
                isStartBlank({ owner: this.core.owners.get(id)?.owner, url: p.url() }) &&
                !this.core.usage.tabParked(id),
            );
          if (unowned !== undefined) {
            const [id, page] = unowned;
            this.assign(id, { owner: conversationId, root });
            this.core.activeOf.set(conversationId, id);
            this.core.emit({ type: "active", conversationId });
            this.core.emit({ type: "state" });
            return page;
          }
          return this.openLocked(conversationId, root);
        })
        .finally(() => {
          this.core.claiming.delete(conversationId);
        });
      this.core.claiming.set(conversationId, claim);
    }
    return claim;
  }

  /** Opens a new tab for the conversation (the caps apply) and makes it its active tab. */
  openTab(conversationId: string, root: string): Promise<Page> {
    return this.core.allocate(() => this.openLocked(conversationId, root));
  }

  /** {@link openTab} inside the allocation chain. */
  private async openLocked(conversationId: string, root: string): Promise<Page> {
    const own = this.core.countOf(conversationId);
    if (own >= MAX_TABS_PER_CONVERSATION) throw new ActionError("failed", CONVERSATION_CAP_MESSAGE);
    if (
      this.core.live().length + this.core.reserved >= MAX_TABS &&
      !(await this.evict(conversationId))
    )
      throw new ActionError("failed", deviceCapMessage(own));
    this.core.reserved++;
    let page: Page;
    try {
      page = await this.core.ctx.newPage();
    } finally {
      this.core.reserved--;
    }
    this.trackPage(page);
    const id = this.core.tabIdOf(page);
    this.assign(id, { owner: conversationId, root });
    this.core.activeOf.set(conversationId, id);
    this.core.emit({ type: "active", conversationId });
    this.core.emit({ type: "state" });
    return page;
  }

  /**
   * Closes one tab to make room at the device cap: an unowned tab first, else a tab of the least
   * recently active conversation that is evictable (not in use, not pinned by a viewer, idle for
   * at least EVICT_MIN_IDLE_MS), its least recently used non-active tab before its active one; tabs
   * a park pins are skipped. Its owner is told. False when no tab qualifies.
   */
  private async evict(forConversation: string): Promise<boolean> {
    const live = this.core.live().filter(([id]) => !this.core.usage.tabParked(id));
    const unowned = live.find(([id]) => !this.core.owners.has(id));
    if (unowned !== undefined) {
      await this.closeEvicted(unowned[0], unowned[1]);
      return true;
    }
    const owners = new Set<string>();
    for (const [id] of live) {
      const o = this.core.owners.get(id)?.owner;
      if (
        o !== undefined &&
        o !== forConversation &&
        !this.core.usage.busy(o) &&
        !this.core.usage.pinned(o) &&
        this.core.usage.idleFor(o) >= EVICT_MIN_IDLE_MS
      )
        owners.add(o);
    }
    const victim = [...owners].sort(
      (a, b) => this.core.usage.lastActiveAt(a) - this.core.usage.lastActiveAt(b),
    )[0];
    if (victim === undefined) return false;
    const active = this.core.activeOf.get(victim);
    const used = (id: string) => this.core.tabUsedAt.get(id) ?? 0;
    const [tabId, page] =
      live
        .filter(([id]) => this.core.owners.get(id)?.owner === victim)
        .sort(
          ([a], [b]) => (a === active ? 1 : 0) - (b === active ? 1 : 0) || used(a) - used(b),
        )[0] ?? [];
    if (tabId === undefined || page === undefined) return false;
    const title = clip(this.core.titles.get(tabId) ?? "", OTHER_TITLE_CHARS) || "no title";
    await this.closeEvicted(tabId, page);
    this.core.noteTo(victim, tabEvicted(tabId, title));
    return true;
  }

  /**
   * Closes an evicted tab, closing from the start: no request or adopt reaches it while its close
   * runs (the close handler forgets it; a tab that would not close is kept as it was).
   */
  private async closeEvicted(tabId: string, page: Page): Promise<void> {
    this.core.closing.add(tabId);
    await page.close().catch(() => {
      this.core.closing.delete(tabId);
    });
  }

  /**
   * Moves a tab to the conversation and makes it its active tab (the tool's and a viewer's adopt).
   * `in_use`: its owner has a request in flight or a park (or a park pins the tab); `cap`: the
   * conversation already owns MAX_TABS_PER_CONVERSATION tabs. The previous owner is told.
   */
  adopt(conversationId: string, root: string, tabId: string): "ok" | "in_use" | "cap" {
    const page = this.core.tabById(tabId);
    const before = this.core.owners.get(tabId);
    if (
      (before?.owner !== conversationId && !this.core.canTransfer(tabId)) ||
      isStartBlank({ owner: before?.owner, url: page.url() })
    )
      throw new ActionError("failed", "Use browser_tabs list to find a tab you can adopt.");
    if (before?.owner === conversationId) {
      this.setActive(conversationId, tabId);
      return "ok";
    }
    if (
      (before !== undefined && this.core.usage.busy(before.owner)) ||
      this.core.usage.tabParked(tabId)
    )
      return "in_use";
    if (this.core.countOf(conversationId) >= MAX_TABS_PER_CONVERSATION) return "cap";
    this.assign(tabId, { owner: conversationId, root });
    this.core.activeOf.set(conversationId, tabId);
    this.core.usage.seen(conversationId, root);
    if (before !== undefined) {
      const title = clip(this.core.titles.get(tabId) ?? "", OTHER_TITLE_CHARS) || "no title";
      this.core.noteTo(before.owner, tabMoved(tabId, title));
    }
    this.core.emit({ type: "active", conversationId });
    this.core.emit({ type: "state" });
    return "ok";
  }

  /**
   * Opens a restored tab for its owner (the first claims the start's blank tab) and starts its
   * navigation without waiting for it.
   */
  async restoreTab(owner: TabOwner, url: string): Promise<string> {
    const page = await this.core.allocate(async () => {
      const blank = this.core
        .live()
        .find(([id, p]) => isStartBlank({ owner: this.core.owners.get(id)?.owner, url: p.url() }));
      if (blank !== undefined) {
        this.assign(blank[0], owner);
        return blank[1];
      }
      this.core.reserved++;
      try {
        const p = await this.core.ctx.newPage();
        this.trackPage(p);
        this.assign(this.core.tabIdOf(p), owner);
        return p;
      } finally {
        this.core.reserved--;
      }
    });
    const id = this.core.tabIdOf(page);
    if (!this.core.activeOf.has(owner.owner)) this.core.activeOf.set(owner.owner, id);
    this.core.usage.seen(owner.owner, owner.root);
    this.core.emit({ type: "active", conversationId: owner.owner });
    this.core.emit({ type: "state" });
    let target: string | undefined;
    try {
      target = normalizeUrl(url);
    } catch {
      // not a URL a tab opens: the tab stays blank
    }
    if (target !== undefined) {
      const nav: Promise<void> = this.viewport.gate
        .then(() => this.navigation.viewerNav(page, { url: target }))
        .finally(() => {
          if (this.core.restoring.get(id) === nav) this.core.restoring.delete(id);
        });
      this.core.restoring.set(id, nav);
    }
    return id;
  }

  /**
   * Waits, at most {@link RESTORE_NAV_WAIT_MS}, for the restore navigations of the conversation's
   * tabs: its first request after a restart (or a crash) must not race them (a navigation of its
   * own would be interrupted by the restore's). Other conversations' tabs are not waited for.
   */
  async restoredTabsOf(conv: string): Promise<void> {
    const navs = this.core
      .tabsOf(conv)
      .map((id) => this.core.restoring.get(id))
      .filter((n) => n !== undefined);
    if (navs.length === 0) return;
    await this.core.boundedWait(Promise.all(navs), RESTORE_NAV_WAIT_MS);
  }

  /**
   * Closes an idle conversation's tabs (except those a park pins) and forgets what the session
   * keeps for it.
   */
  async closeConversation(conversationId: string): Promise<void> {
    const ids = this.core.tabsOf(conversationId).filter((id) => !this.core.usage.tabParked(id));
    await this.closeAndForget([conversationId], ids);
  }

  /**
   * Closes every tab of a deleted conversation and of the conversations whose tree root it is,
   * parked tabs included, and forgets what the session keeps for each of them (the kernel's
   * conversation-deleted notice). `also`: more conversations of that tree the caller knows (the
   * daemon state's, which may own no tab). Never touches the profile. Returns how many tabs it
   * closed.
   */
  async forgetTree(conversationId: string, also: readonly string[] = []): Promise<number> {
    const convs = new Set<string>([conversationId, ...also]);
    const ids: string[] = [];
    for (const [id, o] of this.core.owners) {
      if (o.owner !== conversationId && o.root !== conversationId) continue;
      convs.add(o.owner);
      if (!this.core.closing.has(id)) ids.push(id);
    }
    await this.closeAndForget([...convs], ids);
    return ids.length;
  }

  /** Closes `ids` (their owners dropped first) and forgets the session's state of `convs`. */
  private async closeAndForget(convs: string[], ids: string[]): Promise<void> {
    // from now on these tabs are nobody's: a request arriving before they closed gets a new tab
    for (const id of ids) {
      this.core.closing.add(id);
      this.core.owners.delete(id);
    }
    for (const c of convs) {
      this.core.activeOf.delete(c);
      this.clearQueue(c);
      this.core.unreported.delete(c);
      this.core.claiming.delete(c);
      this.core.actedSeq.delete(c);
      this.viewport.clearConversation(c);
    }
    if (ids.length > 0) await this.keepAPage();
    await Promise.all(
      ids.map((id) =>
        this.core.pages
          .get(id)
          ?.close()
          .catch(() => {
            // a tab that would not close stays, unowned
            this.core.closing.delete(id);
          }),
      ),
    );
    this.core.emit({ type: "state" });
  }

  /**
   * A page opened a popup: it belongs to the opener's owner and becomes its active tab, as in a
   * desktop browser (an unowned opener leaves it unowned). Past the conversation's cap it is closed
   * at once; past the device cap a tab is evicted for it, else it is closed; the owner is told.
   */
  onPopup(opener: Page, popup: Page): void {
    this.trackPage(popup);
    const id = this.core.tabIdOf(popup);
    const o = this.core.owners.get(this.core.tabIdOf(opener));
    if (o === undefined || this.core.owners.has(id) || popup.isClosed()) return;
    const closeIt = (why: string) => {
      this.core.closedOnPurpose.add(popup);
      popup.close().catch(() => undefined);
      this.core.noteTo(
        o.owner,
        `The page opened a popup, but ${why}, so the popup was closed; close a tab and retry if it was needed.`,
      );
    };
    if (this.core.countOf(o.owner) >= MAX_TABS_PER_CONVERSATION) {
      closeIt(`this conversation keeps at most ${MAX_TABS_PER_CONVERSATION} tabs`);
      return;
    }
    this.assign(id, o);
    this.core.activeOf.set(o.owner, id);
    this.core.emit({ type: "active", conversationId: o.owner });
    this.core.emit({ type: "state" });
    // the device cap is checked in the allocation chain, where no tab of the session's own is
    // half opened (a page opening there is not yet in `pages`)
    void this.core.allocate(async () => {
      if (popup.isClosed() || this.core.live().length <= MAX_TABS) return;
      if (!(await this.evict(o.owner))) closeIt(`the browser keeps at most ${MAX_TABS} tabs`);
    });
  }

  async tabsOp(req: Extract<ToolRequest, { op: "tabs" }>): Promise<{ text?: string }> {
    const conv = req.conversationId;
    const root = req.rootConversationId;
    switch (req.action) {
      case "list":
        // never opens a tab (it runs beside the actions; a navigation may be opening one)
        return { text: await this.listText(conv, root) };
      case "open": {
        // a conversation's first tab may be the unowned blank one: that is a new tab too
        const page =
          this.core.countOf(conv) === 0
            ? await this.pageFor(conv, root)
            : await this.openTab(conv, root);
        await this.viewport.gate;
        if (req.url !== undefined) await this.navigation.goto(page, normalizeUrl(req.url));
        return {};
      }
      case "switch": {
        this.core.ownTab(conv, req.tabId);
        this.setActive(conv, req.tabId as string);
        return {};
      }
      case "close": {
        const page = this.core.ownTab(conv, req.tabId);
        await this.closeTab(page);
        return {};
      }
      case "adopt": {
        const id = req.tabId;
        const result = this.adopt(conv, root, this.core.tabIdOf(this.core.tabById(id)));
        if (result === "in_use") throw new ActionError("failed", tabInUse(id ?? ""));
        if (result === "cap") throw new ActionError("failed", CONVERSATION_CAP_MESSAGE);
        return {};
      }
    }
    throw new ActionError("failed", "tabs needs an action: list, open, switch, close or adopt.");
  }

  /**
   * The tab list of a conversation: its own tabs, then its tree's other tabs, then other trees'
   * tabs (unowned ones too, but not a blank start tab), with ids, titles clipped to
   * OTHER_TITLE_CHARS and URLs without query or fragment outside its own; no conversation ids.
   */
  private async listText(conversationId: string, root: string): Promise<string> {
    const own: string[] = [];
    const tree: string[] = [];
    const device: string[] = [];
    for (const [id, p] of this.core.live()) {
      const o = this.core.owners.get(id);
      if (o?.owner === conversationId) {
        const info = await this.readPageInfo(p);
        const active = this.core.activeOf.get(conversationId) === id ? " (active)" : "";
        own.push(`${id}${active}: ${info.title || "(no title)"} ${info.url}`);
        continue;
      }
      if (!this.core.canTransfer(id) || isStartBlank({ owner: o?.owner, url: p.url() })) continue;
      const title = clip(this.core.titles.get(id) ?? "", OTHER_TITLE_CHARS) || "(no title)";
      const line = `${id}: ${title} ${bareUrl(clip(p.url(), MAX_URL_CHARS))}`;
      if (o !== undefined && o.root === root) tree.push(line);
      else device.push(line);
    }
    const lines = [...own];
    if (tree.length > 0) lines.push("Tabs of other conversations in this task:", ...tree);
    if (device.length > 0) lines.push("Tabs of other conversations on this device:", ...device);
    if (tree.length + device.length > 0)
      lines.push(
        "To use another conversation's tab, call browser_tabs with action adopt and its tabId.",
      );
    if (lines.length === 0) return "No browser tabs are open.";
    return lines.join("\n");
  }

  /** Brings a tab to the front of the window (only a viewer in control decides what is front). */
  async bringToFront(tabId: string): Promise<void> {
    await this.core
      .pageById(tabId)
      ?.bringToFront()
      .catch(() => undefined);
  }

  /** Chromium's DOMStorage agent needs a frame of the named origin. Use a private, inert frame
   * without contacting a local server or running its service workers. Session storage is never
   * read from this temporary page.
   */
  withLocalStoragePage(
    origin: URL,
    inspect: (session: CDPSession) => Promise<void>,
  ): Promise<void> {
    return this.core.allocate(async () => {
      const page = await this.core.ctx.newPage();
      this.core.storagePages.add(page);
      try {
        const cdp = await this.core.ctx.newCDPSession(page);
        await cdp.send("Network.setBypassServiceWorker", { bypass: true });
        await page.route("**/*", (route) =>
          route.request().isNavigationRequest() &&
          new URL(route.request().url()).origin === origin.origin
            ? route.fulfill({
                contentType: "text/html",
                headers: { "content-security-policy": "default-src 'none'" },
                body: "<!doctype html>",
              })
            : route.abort(),
        );
        await page.goto(
          new URL(`/.capybara-storage-${randomBytes(16).toString("hex")}`, origin).href,
          {
            waitUntil: "domcontentloaded",
            timeout: ACTION_TIMEOUT_MS,
          },
        );
        await inspect(cdp);
      } finally {
        await page.close().catch(() => undefined);
      }
    });
  }
}
