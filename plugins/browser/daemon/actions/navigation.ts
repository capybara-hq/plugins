// Page navigation, NavWatch, network-change/interrupt recovery and navigation failure diagnosis.

import type { Page, Request, Response } from "playwright-core";
import type { ToolRequest } from "../protocol.js";
import type { SessionCore } from "./core.js";
import type { DialogsAuthController } from "./dialogs-auth.js";
import {
  NET_ERROR_MEANINGS,
  NETWORK_ERROR_RE,
  PROXY_FAILURE_RE,
  type ProxyGuard,
} from "./proxy.js";
import {
  ACTION_TIMEOUT_MS,
  ActionError,
  docUrl,
  firstLine,
  hrefOf,
  isTimeout,
  LOAD_GRACE_MS,
  normalizeUrl,
  timeoutError,
} from "./types.js";

/** Playwright's error for a navigation that a network error page's late commit interrupted. */
const ERROR_PAGE_INTERRUPT_RE = /is interrupted by another navigation to "chrome-error:/;

/** The address of the navigation that interrupted this one, from Playwright's error. */
const INTERRUPTED_BY_RE = /is interrupted by another navigation to "([^"]*)"/;

/** The longest a failed navigation waits for its error page to commit. */
const ERROR_PAGE_WAIT_MS = 2_000;

/** What became of the navigation in flight that took over an aborted `goto`. */
type TakenOver =
  | { kind: "loaded"; response: Response | null }
  | { kind: "failed"; url: string; error: string }
  | { kind: "none" };

/**
 * Runs a navigation (`run`) past changes of the device's network (an interface came or went:
 * Wi-Fi, a VPN, a container network; starting one container adds several): Chromium answers
 * net::ERR_NETWORK_CHANGED and may keep or restart the navigation itself, so it is followed first
 * (`follow`, like one another navigation took over) and run again only when none goes on, as often
 * as the network changes before `deadline` (each run ends only at a real change, never in a tight
 * loop). A navigation the changes kept from loading by its deadline did not load in its time: it
 * ends as a timeout, like one that got no answer, never as the last change's error.
 */
export async function pastNetworkChanges<R>(
  run: () => Promise<R>,
  follow: () => Promise<
    | { kind: "loaded"; response: R }
    | { kind: "failed"; url: string; error: string }
    | { kind: "none" }
  >,
  deadline: number,
  now: () => number = Date.now,
): Promise<R> {
  for (;;) {
    try {
      return await run();
    } catch (e) {
      if (!firstLine(e).includes("net::ERR_NETWORK_CHANGED")) throw e;
      const out = await follow();
      if (out.kind === "loaded") return out.response;
      // only a navigation the network change itself dropped runs again: an abort may be a
      // download or another navigation taking over, never fetched again
      if (out.kind === "failed" && !out.error.includes("ERR_NETWORK_CHANGED"))
        throw new Error(`${out.error} at ${out.url}`);
      if (now() >= deadline) throw timeoutError(`${firstLine(e)}, past the navigation's deadline`);
    }
  }
}

/**
 * Runs `page.goto` (`run`) to `url` past the late error page of the tab's previous failed or
 * stopped navigation: Chromium can commit that page after Playwright reported the failure (the
 * Linux full build), and its commit interrupts a navigation started meanwhile; Chromium may then
 * start that navigation once more itself, which interrupts a run started meanwhile with a
 * navigation to the same address (seen on Linux while interfaces come and go). After either
 * interrupt the navigation is followed (`follow`) when it went on in Chromium, and otherwise
 * started again (the error page is in now), until `deadline`: each run ends only at a real
 * navigation event, never in a tight loop.
 */
export async function pastInterrupts<R>(
  run: () => Promise<R>,
  follow: () => Promise<
    | { kind: "loaded"; response: R }
    | { kind: "failed"; url: string; error: string }
    | { kind: "none" }
  >,
  url: string,
  deadline: number,
  now: () => number = Date.now,
): Promise<R> {
  for (;;) {
    try {
      return await run();
    } catch (e) {
      const msg = firstLine(e);
      const by = INTERRUPTED_BY_RE.exec(msg)?.[1];
      const sameAddress = by !== undefined && docUrl(by) === docUrl(url);
      if (!ERROR_PAGE_INTERRUPT_RE.test(msg) && !sameAddress) throw e;
      const out = await follow();
      if (out.kind === "loaded") return out.response;
      // aborted: the error page took the frame from it, so it runs again; a real net error is
      // its own
      if (out.kind === "failed" && !out.error.includes("net::ERR_ABORTED"))
        throw new Error(`${out.error} at ${out.url}`);
      if (now() >= deadline) throw timeoutError(`${msg}, past the navigation's deadline`);
    }
  }
}

/**
 * Watches a page's main-frame navigations while one `goto` runs, to tell an abort that still
 * shows the page asked for from a real failure: Chromium drops a navigation to an address whose
 * navigation is already in flight (a tab restored at start, the address bar), and that one then
 * redirects and loads (or fails).
 */
class NavWatch {
  private readonly target: string;
  /** The newest main-frame navigation request to the target address (redirects included). */
  private lastOurs: Request | undefined;
  /** The request of `lastOurs`'s chain whose document the main frame committed. */
  private committedOurs: Request | undefined;
  /** The request of `lastOurs`'s chain that failed. */
  private failedOurs: Request | undefined;
  private wake: (() => void) | undefined;
  private readonly onRequest = (r: Request) => {
    if (!r.isNavigationRequest() || r.frame() !== this.page.mainFrame()) return;
    this.lastOurs = this.isOurs(r) ? r : undefined;
    this.wake?.();
  };
  private readonly onNavigated = (f: unknown) => {
    if (f !== this.page.mainFrame()) return;
    const ours = this.lastOurs;
    if (ours !== undefined && docUrl(this.page.mainFrame().url()) === docUrl(ours.url()))
      this.committedOurs = ours;
    this.wake?.();
  };
  private readonly onFailed = (r: Request) => {
    if (r === this.lastOurs) this.failedOurs = r;
    this.wake?.();
  };
  /** After the session's own `requestfinished` handler (registered first) settled the request. */
  private readonly onFinished = (r: Request) => {
    if (!r.isNavigationRequest() || r.frame() !== this.page.mainFrame()) return;
    const wake = () => this.wake?.();
    void r.response().then(wake, wake);
  };

  constructor(
    private readonly page: Page,
    url: string,
    /** The main-frame navigation request in flight (not committed, failed or finished), if any. */
    private readonly pending: () => Request | undefined,
  ) {
    this.target = docUrl(url);
    // a navigation already in flight before this one (the one Chromium may keep)
    const before = pending();
    if (before !== undefined && this.isOurs(before)) this.lastOurs = before;
    page.on("request", this.onRequest);
    page.on("framenavigated", this.onNavigated);
    page.on("requestfailed", this.onFailed);
    page.on("requestfinished", this.onFinished);
  }

  private isOurs(r: Request): boolean {
    let root = r;
    for (let from = r.redirectedFrom(); from !== null; from = from.redirectedFrom()) root = from;
    return docUrl(root.url()) === this.target;
  }

  /** Resolves on the next navigation event or after `ms`. */
  private next(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = () => {
        this.wake = undefined;
        done();
      };
    });
  }

  /**
   * After an abort: waits (until `deadline`, the navigation's own) while a navigation to the
   * target address is in flight, then tells whether it loaded (its document committed; a script
   * may have moved the page on since), failed, or none of ours took over.
   */
  async follow(deadline: number): Promise<TakenOver> {
    for (let r = this.pending(); r !== undefined; r = this.pending()) {
      if (!this.isOurs(r)) return { kind: "none" };
      const left = deadline - Date.now();
      if (left <= 0) return { kind: "none" };
      await this.next(left);
    }
    const final = this.lastOurs;
    if (final === undefined) return { kind: "none" };
    if (this.failedOurs === final) {
      return { kind: "failed", url: final.url(), error: final.failure()?.errorText ?? "" };
    }
    if (this.committedOurs !== final) return { kind: "none" };
    const left = deadline - Date.now();
    if (left <= 0) return { kind: "none" };
    try {
      await this.page.waitForLoadState("domcontentloaded", { timeout: left });
    } catch {
      return { kind: "none" };
    }
    return { kind: "loaded", response: await final.response().catch(() => null) };
  }

  /**
   * The status the newest navigation to the target address was answered with, when it finished
   * without a document (a 204 or 205: Chromium keeps the page and aborts the navigation).
   */
  async emptyAnswer(): Promise<number | undefined> {
    const r = this.lastOurs;
    if (r === undefined || r === this.committedOurs) return undefined;
    const status = (await r.response().catch(() => null))?.status();
    return status === 204 || status === 205 ? status : undefined;
  }

  dispose(): void {
    this.page.off("request", this.onRequest);
    this.page.off("framenavigated", this.onNavigated);
    this.page.off("requestfailed", this.onFailed);
    this.page.off("requestfinished", this.onFinished);
    this.wake?.();
  }
}

/** Handles page navigation, settling after actions, viewer navigation and failure diagnosis. */
export class NavigationController {
  constructor(
    private readonly core: SessionCore,
    private readonly proxy: ProxyGuard,
    private readonly dialogs: DialogsAuthController,
  ) {}

  /** Runs `fn`; when it started a main-frame navigation, waits until that document has loaded. */
  async settled<T>(page: Page, fn: () => Promise<T>): Promise<T> {
    let navigating = false;
    let loaded = false;
    const onReq = (r: { isNavigationRequest(): boolean; frame(): unknown }) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
        navigating = true;
        loaded = false;
      }
    };
    const onLoad = () => {
      loaded = true;
    };
    page.on("request", onReq);
    page.on("domcontentloaded", onLoad);
    try {
      const out = await fn();
      if (navigating && !loaded) {
        await page
          .waitForEvent("domcontentloaded", { timeout: this.core.navigationTimeoutMs })
          .catch(() => undefined);
      }
      return out;
    } finally {
      page.off("request", onReq);
      page.off("domcontentloaded", onLoad);
    }
  }

  async goto(page: Page, url: string): Promise<void> {
    let res: Awaited<ReturnType<Page["goto"]>>;
    // registered first: Playwright may reject the navigation just before it emits the download
    const download = page.waitForEvent("download", { timeout: ACTION_TIMEOUT_MS });
    download.catch(() => undefined);
    // The main frame's navigations while this one runs: another navigation to the same address
    // (a tab restored at start, the address bar) aborts this one but still lands on its page.
    // Following it shares the navigation's own deadline: an aborted navigate takes no longer.
    const deadline = Date.now() + this.core.navigationTimeoutMs;
    const watch = new NavWatch(page, url, () => this.core.pendingNavs.get(page));
    try {
      res = await this.core.ownNav(
        page,
        () => this.gotoPastNetworkChange(page, url, watch, deadline),
        url,
      );
    } catch (e) {
      const recovered = await this.handleGotoError(page, url, e, download, watch, deadline);
      if (recovered === "done") return;
      res = recovered;
    } finally {
      watch.dispose();
    }
    // a plain-http request the proxy refuses loads its 403 page instead of failing
    if (
      res?.status() === 403 &&
      (await this.proxy.checkBlocked(
        page,
        res.url(),
        undefined,
        res.request(),
        // the daemon's own goto has ended here: its own address, not redirected, asks
        res.request().redirectedFrom() === null && hrefOf(res.url()) === hrefOf(url),
      ))
    ) {
      throw new ActionError(
        "blocked",
        `The device's network settings block ${new URL(res.url()).hostname}.`,
      );
    }
    await page.waitForLoadState("load", { timeout: LOAD_GRACE_MS }).catch(() => undefined);
  }

  private async handleGotoError(
    page: Page,
    url: string,
    e: unknown,
    download: Promise<unknown>,
    watch: NavWatch,
    deadline: number,
  ): Promise<"done" | Response | null> {
    const msg = firstLine(e);
    // a sign-in the browser could not answer: the reply names the auth dialog (the full build
    // fails the navigation where the headless shell shows the 401 body)
    if (this.dialogs.signInAsked(page, e)) return "done";
    // a URL that is a file download: it is saved and reported (onDownload), not an error
    if (msg.includes("Download is starting")) {
      await download.catch(() => undefined);
      return "done";
    }
    if (isTimeout(e)) throw await this.navigationTimedOut(page, url);
    if (!msg.includes("net::ERR_ABORTED"))
      throw await this.navigationFailed(page, e, url, msg, true);
    const out = await watch.follow(deadline);
    if (out.kind !== "loaded") {
      const status = await watch.emptyAnswer();
      if (status !== undefined)
        throw new ActionError(
          "failed",
          `${url} answered ${status} with no page to show; the tab shows ${page.url()}.`,
        );
    }
    if (out.kind === "none") throw e;
    if (out.kind === "failed") {
      // the navigation that took over failed: that failure is this one's
      throw await this.navigationFailed(
        page,
        new Error(`${out.error} at ${out.url}`),
        out.url,
        out.error,
        hrefOf(out.url) === hrefOf(url),
      );
    }
    return out.response;
  }

  /** `goto` past changes of the device's network ({@link pastNetworkChanges}). */
  private gotoPastNetworkChange(
    page: Page,
    url: string,
    watch: NavWatch,
    deadline: number,
  ): Promise<Awaited<ReturnType<Page["goto"]>>> {
    return pastNetworkChanges(
      () => this.gotoPastLateErrorPage(page, url, watch, deadline),
      () => watch.follow(deadline),
      deadline,
    );
  }

  /** `page.goto`, past the late error page of the tab's previous navigation ({@link pastInterrupts}). */
  private gotoPastLateErrorPage(
    page: Page,
    url: string,
    watch: NavWatch,
    deadline: number,
  ): Promise<Awaited<ReturnType<Page["goto"]>>> {
    return pastInterrupts(
      // a run after an interrupt or a network change gets what is left of the navigation's
      // time, not all of it
      () =>
        page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: Math.max(1, deadline - Date.now()),
        }),
      () => watch.follow(deadline),
      url,
      deadline,
    );
  }

  /**
   * The error of a navigation that failed with Chromium's net error `error`: a host the proxy
   * refuses is reported as blocked (`run` turns `original` into the blocked reply); any other net
   * error is `unreachable`, saying what the device's network answered when it went through it.
   */
  private async navigationFailed(
    page: Page,
    original: unknown,
    url: string,
    error: string,
    /** The failed navigation is the daemon's own to exactly `url` (a refused local port asks). */
    own = false,
  ): Promise<unknown> {
    const net = /net::(ERR_[A-Z_]+)/.exec(error)?.[1];
    // an abort is not the site's failure: another navigation replaced this one
    if (net === undefined || net === "ERR_ABORTED") return original;
    await this.errorPageCommitted(page);
    const proxied = PROXY_FAILURE_RE.test(error);
    if (proxied && (await this.proxy.checkBlocked(page, url, undefined, undefined, own)))
      return original;
    // a connection-level failure through the device's proxy: what the proxy answers for the host
    // says whether the host, the network rules or the device's network itself is the cause
    if (proxied || NETWORK_ERROR_RE.test(net)) {
      const verdict = await this.proxy.networkVerdict(url);
      if (verdict?.kind === "proxy_down")
        return new ActionError(
          "network_unavailable",
          `${url} could not be loaded (net::${net}): ${verdict.text}`,
        );
      if (verdict !== undefined && verdict.text !== "")
        return new ActionError(
          "unreachable",
          `${url} could not be loaded (net::${net}): ${verdict.text}`,
        );
    }
    const meaning = NET_ERROR_MEANINGS[net];
    return new ActionError(
      "unreachable",
      `${url} could not be loaded (net::${net})${meaning === undefined ? "." : `: ${meaning}.`}`,
    );
  }

  /**
   * Waits (at most {@link ERROR_PAGE_WAIT_MS}) for the error page of the main frame's failed
   * navigation: Chromium commits it after Playwright reported the failure (the Linux full build
   * shows it), and a navigation started before that commit is interrupted by it.
   */
  private async errorPageCommitted(page: Page): Promise<void> {
    if (page.isClosed() || page.mainFrame().url().startsWith("chrome-error:")) return;
    await page
      .waitForEvent("framenavigated", {
        predicate: (f) => f === page.mainFrame() && f.url().startsWith("chrome-error:"),
        timeout: ERROR_PAGE_WAIT_MS,
      })
      .catch(() => undefined);
  }

  /**
   * The error of a navigation that took longer than its time limit. The navigation is stopped
   * first (a navigation left in flight keeps the page's scripts and snapshots waiting for a
   * document that never comes), so the tab goes back to the page it showed and the next request
   * works on it; the message says what the device's network answered for the host.
   */
  async navigationTimedOut(page: Page, url: string): Promise<ActionError> {
    await this.stopNavigation(page);
    const seconds = Math.round(this.core.navigationTimeoutMs / 1000);
    const verdict = await this.proxy.networkVerdict(url, true);
    const detail =
      verdict === undefined || verdict.text === "" ? "no page came in that time." : verdict.text;
    const now = page.isClosed() ? "" : ` The navigation was stopped; the tab shows ${page.url()}.`;
    return new ActionError(
      verdict?.kind === "proxy_down" ? "network_unavailable" : "unreachable",
      `${url} did not load within ${seconds} s: ${detail}${now}`,
    );
  }

  /** Stops the page's navigation in flight (Chromium's stop button); never throws. */
  private async stopNavigation(page: Page): Promise<void> {
    if (page.isClosed()) return;
    try {
      const cdp = await this.core.ctx.newCDPSession(page);
      try {
        await cdp.send("Page.stopLoading");
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    } catch {
      // a page closing meanwhile: nothing left to stop
    }
    this.core.pendingNavs.delete(page);
    const id = this.core.ids.get(page);
    if (id !== undefined && this.core.loadingTabs.delete(id)) this.core.emit({ type: "state" });
  }

  /** Navigates a tab for a viewer (address bar, back, forward, reload); never throws. */
  async viewerNav(
    page: Page,
    nav: { url?: string; action?: "back" | "forward" | "reload" },
  ): Promise<void> {
    try {
      if (nav.url !== undefined) await this.goto(page, normalizeUrl(nav.url));
      else if (nav.action === "back") await this.core.ownNav(page, () => page.goBack());
      else if (nav.action === "forward") await this.core.ownNav(page, () => page.goForward());
      else if (nav.action === "reload")
        await this.core.ownNav(page, () => page.reload(), page.url());
    } catch {
      // the page shows the failure; a refused host arrives as a blocked message
    }
  }

  async navigateOp(
    page: Page,
    req: Extract<ToolRequest, { op: "navigate" }>,
  ): Promise<{ text?: string }> {
    if (req.url !== undefined) {
      await this.goto(page, normalizeUrl(req.url));
      return {};
    }
    if (req.action === "back" || req.action === "forward") {
      const r = await this.core
        .ownNav(page, () => (req.action === "back" ? page.goBack() : page.goForward()))
        .catch(async (e: unknown) => {
          if (this.dialogs.signInAsked(page, e)) return null;
          if (isTimeout(e)) throw await this.navigationTimedOut(page, page.url());
          throw e;
        });
      if (r === null && page.url() === "about:blank") {
        return { text: `No ${req.action === "back" ? "earlier" : "later"} page in this tab.` };
      }
      return {};
    }
    if (req.action === "reload") {
      await this.core
        .ownNav(page, () => page.reload({ waitUntil: "domcontentloaded" }), page.url())
        .catch(async (e: unknown) => {
          if (this.dialogs.signInAsked(page, e)) return null;
          if (isTimeout(e)) throw await this.navigationTimedOut(page, page.url());
          throw e;
        });
      return {};
    }
    throw new ActionError("failed", "navigate needs a url or an action (back, forward, reload).");
  }
}
