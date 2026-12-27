// Page lifecycle tracking, event listeners, favicon resolution, verification detection and pageInfo.

import type { Frame, Page, Request, Response } from "playwright-core";
import { PageLogs } from "../devtools-logs.js";
import { fetchIcon, iconForPanel, iconUrlOf } from "../favicon.js";
import { loopbackGrantHostOf } from "../loopback.js";
import { type BrowserViewport, MAX_TABS } from "../protocol.js";
import { isVerificationPage } from "../verification.js";
import { BROWSER_VIEWPORTS, sameViewport } from "../viewport.js";
import type { ViewportController } from "./capture.js";
import type { SessionCore } from "./core.js";
import type { DialogsAuthController } from "./dialogs-auth.js";
import type { FilesController } from "./files.js";
import type { PermissionsController } from "./permissions.js";
import { PROXY_FAILURE_RE, type ProxyGuard } from "./proxy.js";
import { clip, docUrl, hostOf, MAX_TITLE_CHARS, MAX_URL_CHARS, type TabOwner } from "./types.js";

interface PageNavState {
  latestNavigation: Request | undefined;
}

function shouldProbeFailedRequest(err: string, url: string): boolean {
  if (PROXY_FAILURE_RE.test(err) || err.includes("ERR_NETWORK_CHANGED")) return true;
  return (
    loopbackGrantHostOf(hostOf(url)) !== undefined &&
    /ERR_[A-Z_]+/.test(err) &&
    !err.includes("ERR_ABORTED") &&
    !err.includes("ERR_BLOCKED_BY_CLIENT")
  );
}

/** Attaches Playwright page listeners and maintains per-page titles, favicons and blockers. */
export class PageTracker {
  constructor(
    private readonly core: SessionCore,
    private readonly proxy: ProxyGuard,
    private readonly dialogs: DialogsAuthController,
    private readonly permissions: PermissionsController,
    private readonly viewport: ViewportController,
    private readonly files: FilesController,
    private readonly onPopup: (opener: Page, popup: Page) => void,
    private readonly onActiveMovedOff: (conversationId: string, tabId: string) => void,
  ) {}

  track(page: Page): void {
    if (this.core.ids.has(page)) return;
    const id = `${this.core.tabPrefix}${this.core.nextId++}`;
    this.core.ids.set(page, id);
    this.core.pages.set(id, page);
    this.core.logs.set(page, new PageLogs(page));

    const nav: PageNavState = { latestNavigation: undefined };
    const refresh = () => this.refreshPage(page, id);

    page.on("requestfinished", (r) => this.handleRequestFinished(page, r));
    page.on("request", (r) => this.handleRequest(page, id, nav, r));
    page.on("framenavigated", (f) => this.handleFrameNavigated(page, id, nav, f, refresh));
    page.on("domcontentloaded", refresh);
    page.on("load", () => {
      this.core.loadingTabs.delete(id);
      refresh();
      void this.resolveFavicon(page, id);
    });
    page.on("requestfailed", (r) => this.handleRequestFailed(page, id, nav, r));
    page.on("response", (r) => this.handleResponse(page, id, nav, r));
    page.on("dialog", (d) => this.dialogs.onDialog(page, d));
    page.on("download", (d) => this.files.onDownload(page, d));
    page.on("filechooser", () => this.handleFileChooser(id));
    // fires on the opener, `noopener` popups included: the popup is its opener's owner's
    page.on("popup", (p) => this.onPopup(page, p));
    page.on("close", () => this.handlePageClose(page, id));
  }

  private refreshPage(page: Page, id: string): void {
    page
      .title()
      .then((t) => this.core.titles.set(id, t))
      .catch(() => undefined)
      .then(() => this.checkVerification(page, id))
      .finally(() => this.core.emit({ type: "state" }));
  }

  private settlePendingNav(page: Page, r: Request): void {
    if (this.core.pendingNavs.get(page) === r) this.core.pendingNavs.delete(page);
  }

  // a redirect hop finishes too: its navigation goes on (the next hop's request follows);
  // any other finish (a 204, a download, a 3xx without Location) ends it
  private handleRequestFinished(page: Page, r: Request): void {
    if (this.core.pendingNavs.get(page) !== r) return;
    void r.response().then(
      (res) => {
        const status = res?.status() ?? 0;
        const redirects = status >= 300 && status < 400 && res?.headers().location;
        if (!redirects) this.settlePendingNav(page, r);
      },
      () => this.settlePendingNav(page, r),
    );
  }

  private handleRequest(page: Page, id: string, nav: PageNavState, r: Request): void {
    if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return;
    nav.latestNavigation = r;
    this.core.unreachableLocalPorts.delete(id);
    this.core.pendingNavs.set(page, r);
    this.core.loadingTabs.add(id);
    this.core.emit({ type: "state" });
  }

  private handleFrameNavigated(
    page: Page,
    id: string,
    nav: PageNavState,
    f: Frame,
    refresh: () => void,
  ): void {
    if (f !== page.mainFrame()) return;
    // about:blank and history restores can commit without a new request. Keep a failed
    // navigation's diagnosis when Chromium commits its own error document.
    if (
      nav.latestNavigation !== undefined &&
      !f.url().startsWith("chrome-error:") &&
      docUrl(f.url()) !== docUrl(nav.latestNavigation.url())
    ) {
      nav.latestNavigation = undefined;
      this.core.unreachableLocalPorts.delete(id);
    }
    this.core.pendingNavs.delete(page);
    // a new document: a verification shown before is gone (refresh looks at the new one)
    this.core.blockers.delete(id);
    // its permission reports count afresh; an auth dialog of another document is gone
    this.permissions.clearPage(page);
    this.dialogs.clearAuthOnNavigation(id, f.url());
    this.viewport.refreshViewport(page, true);
    refresh();
  }

  private handleRequestFailed(page: Page, id: string, nav: PageNavState, r: Request): void {
    this.settlePendingNav(page, r);
    const err = r.failure()?.errorText ?? "";
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
      this.core.loadingTabs.delete(id);
      if (PROXY_FAILURE_RE.test(err)) {
        void this.proxy.checkLocalConnection(id, r, () => nav.latestNavigation === r);
      }
      this.core.emit({ type: "state" });
    }
    // a request the device's network change dropped may have been a refused one: the proxy is
    // asked about its host too (a network change hides the tunnel's answer); so is any failed
    // request to a local port (how a refused plain request surfaces differs by Chromium build:
    // a 403 page, an empty answer), except the per-tab check's own abort, recorded already
    if (this.core.proxy !== undefined && shouldProbeFailedRequest(err, r.url())) {
      this.proxy.checkBlocked(page, r.url(), this.proxy.pageToOpen(page, r), r);
    }
  }

  private handleResponse(page: Page, id: string, nav: PageNavState, r: Response): void {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) {
      this.core.docStatus.set(id, r.status());
      if (r.status() === 401) this.dialogs.onUnauthorized(page, id, r);
      if (r.status() === 502) {
        const req = r.request();
        void this.proxy.checkLocalConnection(id, req, () => nav.latestNavigation === req);
      }
    }
    if (this.core.proxy !== undefined && r.status() === 403 && r.url().startsWith("http:")) {
      this.proxy.checkBlocked(page, r.url(), this.proxy.pageToOpen(page, r.request()), r.request());
    }
  }

  private handleFileChooser(id: string): void {
    const o = this.core.owners.get(id);
    this.core.noteTo(
      o?.owner,
      "The page opened a file chooser; use the upload tool with the file input's ref.",
    );
    if (o !== undefined)
      this.core.emit({ type: "dialog", kind: "file", message: "", root: o.root });
  }

  private handlePageClose(page: Page, id: string): void {
    // a tab of a conversation that closed without the session closing it (a crash closes
    // them all, before the context's close): reopened if the browser is launched again
    const lostOwner = this.core.owners.get(id);
    if (
      lostOwner !== undefined &&
      !this.core.closing.has(id) &&
      !this.core.closedOnPurpose.has(page)
    ) {
      this.recordLost(lostOwner, id, page);
    }
    this.core.pendingNavs.delete(page);
    this.core.pages.delete(id);
    this.core.closing.delete(id);
    this.core.titles.delete(id);
    this.core.loadingTabs.delete(id);
    this.core.blockers.delete(id);
    this.core.favicons.delete(id);
    this.core.docStatus.delete(id);
    this.core.unreachableLocalPorts.delete(id);
    this.core.tabUsedAt.delete(id);
    this.core.gainedAt.delete(id);
    this.core.clicks.delete(id);
    this.dialogs.clearHeld(id);
    this.permissions.clearTab(id);
    this.viewport.clearPage(page);
    const o = this.core.owners.get(id);
    this.core.owners.delete(id);
    if (o !== undefined) this.onActiveMovedOff(o.owner, id);
    this.core.usage.tabClosed(id);
    this.core.watches.tabClosed(id);
    this.core.emit({ type: "state" });
  }

  private recordLost(o: TabOwner, id: string, page: Page): void {
    const url = page.url();
    if (!/^https?:\/\//i.test(url)) return;
    this.core.lost.push({
      url,
      owner: o.owner,
      root: o.root,
      active: this.core.activeOf.get(o.owner) === id,
      at: this.core.clock.now(),
    });
    if (this.core.lost.length > MAX_TABS) this.core.lost.shift();
  }

  /**
   * Finds the loaded page's icon and fetches it through the browser (the device's network rules
   * apply); a new address replaces the tab's icon, the same one is not fetched again. Any failure
   * leaves no icon (the panel's placeholder) and never affects the page.
   */
  private async resolveFavicon(page: Page, id: string): Promise<void> {
    try {
      const url = await iconUrlOf(page);
      if (this.core.pages.get(id) !== page) return;
      if (url === null) {
        if (this.core.favicons.delete(id)) this.core.emit({ type: "state" });
        return;
      }
      if (this.core.favicons.get(id)?.url === url) return;
      const cdp = await this.core.ctx.newCDPSession(page);
      let data: string | null = null;
      try {
        const bytes = await fetchIcon(cdp, url);
        data = bytes === null ? null : await iconForPanel(cdp, bytes);
      } finally {
        await cdp.detach().catch(() => undefined);
      }
      if (this.core.pages.get(id) !== page) return;
      this.core.favicons.set(id, { url, data });
      this.core.emit({ type: "state" });
    } catch {
      // a closed page or a refused fetch: no icon
    }
  }

  /**
   * Looks at the tab's page now and records or clears its verification blocker; true when it
   * shows a verification page.
   */
  async checkVerification(page: Page, id: string): Promise<boolean> {
    if (id === "") return false;
    // bounded: a page whose navigation hangs keeps locator queries waiting (no timeout of their own)
    const blocked = await this.core.bounded(
      isVerificationPage(page, this.core.docStatus.get(id)),
      false,
    );
    if (this.core.pages.get(id) !== page) return false;
    const before = this.core.blockers.get(id);
    if (blocked) {
      const url = clip(page.url(), MAX_URL_CHARS);
      if (before?.url !== url) {
        this.core.blockers.set(id, { kind: "verification", url });
        this.core.emit({ type: "state" });
      }
    } else if (before !== undefined) {
      this.core.blockers.delete(id);
      this.core.emit({ type: "state" });
    }
    return blocked;
  }

  async pageInfo(
    page: Page,
  ): Promise<{ url: string; title: string; tabId: string; viewport?: BrowserViewport }> {
    const known = this.core.titles.get(this.core.tabIdOf(page)) ?? "";
    // a page a JS dialog blocks answers no query: its known title
    const title =
      this.dialogs.blockingDialog(page) !== undefined
        ? known
        : await this.core.bounded(
            page.title().catch(() => known),
            known,
          );
    return {
      url: clip(page.url(), MAX_URL_CHARS),
      title: clip(title, MAX_TITLE_CHARS),
      tabId: this.core.tabIdOf(page),
      ...(sameViewport(this.viewport.appliedViewport(page), BROWSER_VIEWPORTS.desktop)
        ? {}
        : { viewport: this.viewport.appliedViewport(page) }),
    };
  }
}
