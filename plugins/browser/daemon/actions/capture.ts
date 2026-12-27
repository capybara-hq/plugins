// Viewport profiles, geolocation emulation, clipped JPEG captures and viewer touch input.

import type { CDPSession, Page } from "playwright-core";
import type {
  BrowserViewport,
  GeolocationOverride,
  ToolOp,
  ViewerViewport,
  ViewportProfile,
} from "../protocol.js";
import {
  BROWSER_VIEWPORTS,
  mobileUserAgent,
  sameViewport,
  type TouchAction,
  TouchTranslator,
  viewportFromRequest,
} from "../viewport.js";
import type { SessionCore } from "./core.js";
import { ActionError } from "./types.js";

export interface JpegCapture {
  data: string;
  width: number;
  height: number;
}

/** The pixel size of a JPEG (its first SOF marker); zero when none is found. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) break;
    const marker = jpeg[i + 1] ?? 0;
    const len = jpeg.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: jpeg.readUInt16BE(i + 5), width: jpeg.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

// capybara:allow-module-state read-only constant (device service process, not the kernel)
const QUALITIES = [80, 60, 40, 25];
// capybara:allow-module-state read-only constant (device service process, not the kernel)
const SCALES = [1, 0.75, 0.5, 0.35, 0.25, 0.15];

/**
 * A JPEG of the page whose decoded size is at most `maxBytes`: quality, then scale, go down
 * until it fits; null when even the smallest does not. `maxScale` caps the scale (a viewer's
 * maximum size); `fullPage` captures beyond the viewport.
 */
export async function captureFitting(
  cdp: CDPSession,
  opts: { maxBytes: number; maxScale?: number; fullPage?: boolean; deviceScale?: number },
): Promise<JpegCapture | null> {
  const metrics = await cdp.send("Page.getLayoutMetrics");
  const vv = metrics.cssVisualViewport;
  const content = metrics.cssContentSize;
  const area = opts.fullPage
    ? { x: 0, y: 0, width: content.width, height: Math.min(content.height, 16_384) }
    : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
  const maxScale = Math.min(1, opts.maxScale ?? 1);
  // a zoomed-out visual viewport (a mobile page without a viewport tag) shows its CSS pixels
  // smaller: the capture follows what is shown, not the layout's size
  const zoom = opts.fullPage !== true && vv.scale > 0 && vv.scale < 1 ? vv.scale : 1;
  // a session emulating a device scale captures at it: the image stays in CSS pixels
  const device = opts.deviceScale !== undefined && opts.deviceScale > 0 ? opts.deviceScale : 1;
  for (const s of SCALES) {
    const scale = s * maxScale * zoom;
    if (scale * area.width < 16) break;
    for (const quality of QUALITIES) {
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality,
        clip: { ...area, scale: scale / device },
        captureBeyondViewport: opts.fullPage === true,
      });
      const bytes = Buffer.from(shot.data, "base64");
      if (bytes.length <= opts.maxBytes) return { data: shot.data, ...jpegSize(bytes) };
    }
  }
  return null;
}

function touchEventType(
  kind: "start" | "move" | "end" | "cancel",
): "touchStart" | "touchMove" | "touchEnd" | "touchCancel" {
  switch (kind) {
    case "start":
      return "touchStart";
    case "move":
      return "touchMove";
    case "end":
      return "touchEnd";
    case "cancel":
      return "touchCancel";
  }
}

/** Manages viewport profiles, geolocation overrides, CDP sessions, captures and touch input. */
export class ViewportController {
  /** The person's temporary override and the viewports the agent set on its own tabs. */
  private profile: ViewportProfile | undefined;
  private readonly viewports = new Map<string, BrowserViewport>();
  private readonly geolocations = new Map<string, GeolocationOverride>();
  private readonly appliedGeolocation = new WeakMap<Page, GeolocationOverride | null>();
  /** Tabs whose viewport changed at the most recent hand back. */
  private readonly restoredViewportTabs = new WeakSet<Page>();
  private readonly appliedViewports = new WeakMap<Page, BrowserViewport>();
  /** The CDP sessions holding the phone overrides, per page (detached on restore). */
  private readonly profileSessions = new Map<Page, Promise<CDPSession | undefined>[]>();
  /** Every agent request waits for this (a restore to desktop after hand back). */
  private viewportGate: Promise<void> = Promise.resolve();
  /** The clipped captures queued or running (a profile change waits for them: see `capture`). */
  private readonly captures = new Set<Promise<unknown>>();
  /** The profile sessions that sent device metrics (a capture through one puts them back). */
  private readonly withMetrics = new WeakSet<CDPSession>();
  /** The newest clipped capture (they run one at a time). */
  private captureTail: Promise<unknown> = Promise.resolve();
  private mobileUa: string | undefined;
  /** The pages' own user agent (given back when the phone profile ends). */
  private desktopUa: string | undefined;
  /** The desktop translation of a viewer's touch input (tap, pan). */
  private readonly touchTranslator: TouchTranslator;

  constructor(
    private readonly core: SessionCore,
    private readonly hasBlockingDialog: (page: Page) => boolean,
  ) {
    this.touchTranslator = new TouchTranslator(() => this.core.clock.now());
  }

  get gate(): Promise<void> {
    return this.viewportGate;
  }

  clearConversation(conversationId: string): void {
    this.viewports.delete(conversationId);
    this.geolocations.delete(conversationId);
  }

  clearPage(page: Page): void {
    this.profileSessions.delete(page);
  }

  /** The viewport of the shown tab, or desktop while waiting for a tab. */
  viewportFor(page: Page | undefined): ViewerViewport {
    const { width, height, mobile } = this.appliedViewport(page);
    return { width, height, mobile };
  }

  appliedViewport(page: Page | undefined): BrowserViewport {
    return (
      (page === undefined ? undefined : this.appliedViewports.get(page)) ??
      BROWSER_VIEWPORTS.desktop
    );
  }

  private desiredViewport(page: Page): BrowserViewport {
    if (this.profile !== undefined) return BROWSER_VIEWPORTS[this.profile];
    const owner = this.core.ownerOfPage(page)?.owner;
    return (
      (owner === undefined ? undefined : this.viewports.get(owner)) ?? BROWSER_VIEWPORTS.desktop
    );
  }

  savedViewport(conversationId: string): BrowserViewport | undefined {
    return this.viewports.get(conversationId);
  }

  restoreSavedViewport(conversationId: string, viewport: BrowserViewport): void {
    this.viewports.set(conversationId, viewport);
  }

  savedGeolocation(conversationId: string): GeolocationOverride | undefined {
    return this.geolocations.get(conversationId);
  }

  restoreSavedGeolocation(conversationId: string, location: GeolocationOverride): void {
    this.geolocations.set(conversationId, location);
  }

  setSavedGeolocation(conversationId: string, location: GeolocationOverride | undefined): void {
    if (location === undefined) this.geolocations.delete(conversationId);
    else this.geolocations.set(conversationId, location);
  }

  locationEmulated(page: Page | undefined): boolean {
    return page !== undefined && this.appliedGeolocation.get(page) != null;
  }

  restoredViewport(page: Page | undefined): boolean {
    return page !== undefined && this.restoredViewportTabs.has(page);
  }

  private desiredGeolocation(page: Page): GeolocationOverride | null {
    const owner = this.core.ownerOfPage(page)?.owner;
    return (owner === undefined ? undefined : this.geolocations.get(owner)) ?? null;
  }

  /** Switch the person's tabs temporarily. Hand back restores each owner's own viewport. */
  setProfile(profile?: ViewportProfile): Promise<void> {
    if (profile === this.profile) return this.viewportGate;
    if (profile !== undefined && profile !== "desktop" && profile !== "phone")
      return this.viewportGate;
    this.profile = profile;
    this.touchTranslator.reset();
    return this.queueProfileChange(async () => {
      await Promise.all(
        this.core.live().map(async ([, page]) => {
          const before = this.appliedViewport(page);
          await this.applyViewport(page);
          if (profile === undefined && !sameViewport(before, this.appliedViewport(page)))
            this.restoredViewportTabs.add(page);
          else this.restoredViewportTabs.delete(page);
        }),
      );
      this.core.emit({ type: "state" });
    });
  }

  async setConversationViewport(
    conv: string,
    req: Extract<ToolOp, { op: "viewport" }>,
  ): Promise<string> {
    const vp = viewportFromRequest(req);
    if (sameViewport(vp, BROWSER_VIEWPORTS.desktop)) this.viewports.delete(conv);
    else this.viewports.set(conv, vp);
    await this.queueProfileChange(async () => {
      await Promise.all(
        this.core.tabsOf(conv).map((id) => this.applyViewport(this.core.tabById(id))),
      );
      this.core.emit({ type: "state" });
    });
    return `Viewport ${vp.width}x${vp.height} (${vp.name}), scale ${vp.scale}, ${vp.mobile ? "mobile" : "desktop"}.`;
  }

  /**
   * The CDP session that holds a page's profile overrides (the newest of its sessions), made on
   * first use; `fresh` makes a new one (after a navigation, a renderer swapped in for another site
   * follows no session made before). Sessions are kept: a detach drops every device metric of the
   * page, Playwright's included, which it does not send again; the restore ends them in order.
   */
  private profileSession(page: Page, fresh = false): Promise<CDPSession | undefined> {
    const list = this.profileSessions.get(page) ?? [];
    const last = list.at(-1);
    if (last !== undefined && !fresh) return last;
    const made = (async () => {
      try {
        const cdp = await this.core.ctx.newCDPSession(page);
        // the agent's user agent, given back on restore (read before any override)
        this.desktopUa ??= await this.core.bounded(
          cdp
            .send("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true })
            .then((r) => (typeof r.result.value === "string" ? r.result.value : undefined)),
          undefined,
        );
        this.mobileUa ??= mobileUserAgent(this.desktopUa ?? "");
        return cdp;
      } catch {
        return undefined;
      }
    })();
    list.push(made);
    this.profileSessions.set(page, list);
    return made;
  }

  /** Keep Playwright's view size and the page's metrics on the same CDP profile. */
  async applyViewport(page: Page, refresh = false): Promise<void> {
    if (page.isClosed() || this.hasBlockingDialog(page)) return;
    const vp = this.desiredViewport(page);
    const before = this.appliedViewport(page);
    const viewportChanged = !sameViewport(vp, before);
    const fresh = refresh && !sameViewport(vp, BROWSER_VIEWPORTS.desktop);
    const geo = this.desiredGeolocation(page);
    if (!viewportChanged && !fresh && geo === this.appliedGeolocation.get(page)) return;
    const cdp = await this.profileSession(page, fresh);
    if (cdp === undefined || page.isClosed()) return;
    try {
      await this.detachStaleSessions(page);
      if (viewportChanged || fresh) await this.applyViewportMetrics(page, cdp, vp);
      // Empty parameters emulate an unavailable position, so Chrome never asks the host OS.
      await cdp.send("Emulation.setGeolocationOverride", geo ?? {});
      this.appliedGeolocation.set(page, geo);
    } catch (error) {
      if (!page.isClosed()) throw error;
    }
  }

  private async detachStaleSessions(page: Page): Promise<void> {
    const list = this.profileSessions.get(page) ?? [];
    this.profileSessions.set(page, list.slice(-1));
    for (const old of list.slice(0, -1)) await (await old)?.detach().catch(() => undefined);
  }

  private async applyViewportMetrics(
    page: Page,
    cdp: CDPSession,
    vp: BrowserViewport,
  ): Promise<void> {
    if (page.viewportSize()?.width !== vp.width || page.viewportSize()?.height !== vp.height)
      await page.setViewportSize({ width: vp.width, height: vp.height });
    await this.applyMetrics(cdp, vp);
    await cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled: vp.mobile,
      maxTouchPoints: vp.mobile ? 5 : 1,
    });
    const userAgent = vp.mobile ? this.mobileUa : this.desktopUa;
    if (userAgent !== undefined) await cdp.send("Emulation.setUserAgentOverride", { userAgent });
    this.appliedViewports.set(page, vp);
  }

  private async applyMetrics(cdp: CDPSession, vp: BrowserViewport): Promise<void> {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.scale,
      mobile: vp.mobile,
      screenWidth: vp.width,
      screenHeight: vp.height,
    });
    this.withMetrics.add(cdp);
  }

  refreshViewport(page: Page, navigation = false): void {
    const before = this.appliedViewport(page);
    const desired = this.desiredViewport(page);
    if (
      sameViewport(before, desired) &&
      this.desiredGeolocation(page) === this.appliedGeolocation.get(page) &&
      (!navigation || sameViewport(desired, BROWSER_VIEWPORTS.desktop))
    )
      return;
    void this.queueProfileChange(async () => {
      await this.applyViewport(page, navigation);
      this.core.emit({ type: "state" });
    }).catch(() => undefined);
  }

  /**
   * Queues a change of the pages' device metrics in the profile chain (the viewport gate): it runs
   * after the changes before it and once the clipped captures in flight are done (bounded: a
   * capture of a page a JS dialog holds never answers).
   */
  queueProfileChange(change: () => Promise<unknown>): Promise<void> {
    const run = async () => {
      await this.core.bounded(Promise.allSettled([...this.captures]), []);
      await change();
    };
    const next = this.viewportGate.then(run, run);
    this.viewportGate = next.catch(() => undefined);
    return next;
  }

  /**
   * A clipped capture of a page (`captureFitting`, plugins#298). Chromium captures a clip by
   * replacing the page's device emulation with a temporary one built from the capturing session's
   * own metrics and, when done, puts back that session's metrics as they were at the start: from
   * a session without metrics the page is left with none (at the view size of the start, the
   * window's on macOS), a profile change in between is lost, and a second capture meanwhile reads
   * the temporary metrics. So a capture goes through the page's metrics session, runs alone (each
   * waits for the one before, bounded: a capture of a page a JS dialog holds never answers),
   * starts once no profile change is queued, and a change waits for the captures queued before it.
   */
  async capture(
    page: Page,
    opts: { maxBytes: number; maxScale?: number; fullPage?: boolean },
  ): Promise<JpegCapture | null> {
    for (;;) {
      const gate = this.viewportGate;
      await gate;
      if (gate === this.viewportGate) break;
    }
    const before = this.captureTail;
    const shot = (async () => {
      await this.core.bounded(before, undefined);
      const cdp = await this.metricsSession(page);
      if (cdp === undefined) throw new ActionError("failed", "The tab is gone.");
      const scale = this.appliedViewport(page).scale;
      return captureFitting(cdp, { ...opts, deviceScale: scale });
    })();
    this.captureTail = shot.catch(() => undefined);
    this.captures.add(shot);
    try {
      return await shot;
    } finally {
      this.captures.delete(shot);
    }
  }

  /**
   * The session a page's captures go through: its profile session, holding the metrics of the
   * profile applied (sent now if it never sent any). A capture puts back the metrics of its own
   * session when done, so on this one it puts back the page's real metrics.
   */
  private async metricsSession(page: Page): Promise<CDPSession | undefined> {
    const cdp = await this.profileSession(page);
    if (cdp === undefined || this.withMetrics.has(cdp)) return cdp;
    await this.applyMetrics(cdp, this.appliedViewport(page));
    return cdp;
  }

  /**
   * A viewer's touch input on a page: touch events in the phone profile; in desktop a tap clicks
   * and a one-finger pan scrolls (anything else is ignored).
   */
  async touch(
    page: Page,
    kind: "start" | "move" | "end" | "cancel",
    points: { id: number; x: number; y: number }[],
    current: () => boolean,
    markDispatched: () => void,
  ): Promise<"local" | undefined> {
    if (this.appliedViewport(page).mobile) {
      const cdp = await this.profileSession(page);
      if (cdp === undefined || !current()) return;
      markDispatched();
      await cdp
        .send("Input.dispatchTouchEvent", {
          type: touchEventType(kind),
          touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id })),
        })
        .catch(() => undefined);
      return;
    }
    if (!current()) return;
    const actions = this.touchTranslator.feed(kind, points);
    if (actions.length === 0) return "local";
    for (const action of actions) {
      if (!current()) return;
      await this.runTouchAction(page, action, current, markDispatched);
    }
  }

  private async runTouchAction(
    page: Page,
    action: TouchAction,
    current: () => boolean,
    markDispatched: () => void,
  ): Promise<void> {
    try {
      if (action.kind === "click") {
        markDispatched();
        await page.mouse.click(action.x, action.y);
      } else {
        await page.mouse.move(action.x, action.y);
        if (!current()) return;
        markDispatched();
        await page.mouse.wheel(action.dx, action.dy);
      }
    } catch {
      // the page closed or moved on under the finger
    }
  }
}
