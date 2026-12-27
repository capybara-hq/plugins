// BrowserSession orchestrator: wires domain controllers, serializes per-conversation queues and runs requests.

import type { BrowserContext, Page } from "playwright-core";
import { SiteAccessRefusal } from "../devtools-site.js";
import {
  type BrowserViewport,
  type GeolocationOverride,
  MAX_TABS,
  type PendingDialogView,
  type ToolErrorCode,
  type ToolReply,
  type ToolRequest,
  type ViewerViewport,
  type ViewportProfile,
  type WatchState,
} from "../protocol.js";
import { VERIFICATION_NOTE } from "../verification.js";
import type { Watches } from "../watches.js";
import { type JpegCapture, ViewportController } from "./capture.js";
import { type BrowserSessionOptions, SessionCore } from "./core.js";
import { DialogsAuthController } from "./dialogs-auth.js";
import { FilesController } from "./files.js";
import { InteractionController, type OpOutput } from "./interaction.js";
import { NavigationController } from "./navigation.js";
import { PageTracker } from "./page-tracker.js";
import { PermissionsController } from "./permissions.js";
import { blockedMessage, ProxyGuard, probeNote } from "./proxy.js";
import { TabsController } from "./tabs.js";
import {
  ACTION_TIMEOUT_MS,
  ActionError,
  blockedHostsOf,
  type Collector,
  firstLine,
  isActing,
  type LostTab,
  type SessionEvent,
  TAKEN_OVER_MESSAGE,
  type TabInfo,
  type TabOwner,
} from "./types.js";
import { WaitController } from "./wait.js";

function isBesideOp(req: ToolRequest): boolean {
  return (
    req.op === "wait" ||
    req.op === "watch_end" ||
    req.op === "dialog" ||
    (req.op === "tabs" && (req.action === "list" || req.action === "adopt"))
  );
}

function errorCodeOf(e: unknown): ToolErrorCode {
  if (e instanceof SiteAccessRefusal) return "site_access";
  if (e instanceof ActionError) return e.code;
  if (e instanceof Error && e.name === "TimeoutError") return "timeout";
  return "failed";
}

function buildErrorReply(e: unknown, c: Collector): ToolReply {
  let code = errorCodeOf(e);
  let message = e instanceof ActionError ? e.message : firstLine(e);
  // Only noted local ports were refused: the note says why, and no ask follows, so the reply
  // is not `blocked` (whose next step is the network note). How the refused hop surfaces
  // differs by Chromium build (a proxy's 403 page, a net error, the per-tab abort): a refusal
  // the daemon made itself or a 403 page is replaced by the note, any other failure keeps its
  // own text before it.
  if (c.blocked.size === 0 && c.probes.size > 0 && (code === "blocked" || code === "unreachable")) {
    const own = code === "blocked" || message.includes("ERR_BLOCKED_BY_CLIENT");
    code = "unreachable";
    message = own ? probeNote(c.probes) : `${message} ${probeNote(c.probes)}`;
  }
  if (
    c.blocked.size > 0 &&
    code !== "no_such_ref" &&
    code !== "taken_over" &&
    code !== "site_access"
  ) {
    code = "blocked";
    // the plugin server adds the one next step (the network ask or note), so no advice here
    message = blockedMessage(blockedHostsOf(c));
  }
  return {
    ok: false,
    error: code,
    message,
    blockedHosts: blockedHostsOf(c),
    ...(e instanceof SiteAccessRefusal && e.challenge !== undefined
      ? { siteAccess: e.challenge }
      : {}),
  };
}

export class BrowserSession {
  private readonly core: SessionCore;
  private readonly proxyGuard: ProxyGuard;
  private readonly viewport: ViewportController;
  private readonly dialogs: DialogsAuthController;
  private readonly permissions: PermissionsController;
  private readonly files: FilesController;
  private readonly navigation: NavigationController;
  private readonly tracker: PageTracker;
  private readonly tabsCtrl: TabsController;
  private readonly waitCtrl: WaitController;
  private readonly interaction: InteractionController;

  /** The action queues, by {@link queueKey}. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Parked long waits (browser long waits spec §6.2), bound to tabs of this session. */
  readonly watches: Watches;
  /** Resolves once the permission binding and init script are installed (never rejects). */
  readonly ready: Promise<void>;

  constructor(ctx: BrowserContext, opts: BrowserSessionOptions) {
    this.core = new SessionCore(ctx, opts);
    this.watches = this.core.watches;
    this.proxyGuard = new ProxyGuard(this.core);
    this.files = new FilesController(this.core);
    this.viewport = new ViewportController(
      this.core,
      (page) => this.dialogs.blockingDialog(page) !== undefined,
    );
    this.dialogs = new DialogsAuthController(
      this.core,
      (page) => this.viewport.refreshViewport(page),
      (page, nav) => this.navigation.viewerNav(page, nav),
    );
    this.permissions = new PermissionsController(this.core, this.viewport);
    this.navigation = new NavigationController(this.core, this.proxyGuard, this.dialogs);
    this.tracker = new PageTracker(
      this.core,
      this.proxyGuard,
      this.dialogs,
      this.permissions,
      this.viewport,
      this.files,
      (opener, popup) => this.tabsCtrl.onPopup(opener, popup),
      (conv, tabId) => this.tabsCtrl.activeMovedOff(conv, tabId),
    );
    this.tabsCtrl = new TabsController(
      this.core,
      this.viewport,
      this.navigation,
      (page) => this.tracker.track(page),
      (page) => this.tracker.pageInfo(page),
      (conv) => this.queues.delete(this.queueKey(conv)),
    );
    this.waitCtrl = new WaitController(this.core, this.dialogs, this.files);
    this.interaction = new InteractionController(
      this.core,
      this.viewport,
      this.dialogs,
      this.permissions,
      this.files,
      this.navigation,
      this.tabsCtrl,
      this.waitCtrl,
    );

    ctx.setDefaultTimeout(ACTION_TIMEOUT_MS);
    ctx.setDefaultNavigationTimeout(this.core.navigationTimeoutMs);
    ctx.on("page", (p) => this.onContextPage(p));
    for (const p of ctx.pages()) this.tracker.track(p);
    // the loopback route after the credential route: the last route added is asked first
    this.ready = Promise.all([
      this.permissions.installPermissionReports(),
      this.dialogs.installAuthRoute().then(() => this.proxyGuard.installLoopbackRoute()),
    ]).then(() => undefined);
  }

  private onContextPage(p: Page): void {
    if (this.core.ids.has(p)) return;
    this.tracker.track(p);
    this.core.emit({ type: "state" });
    // A popup is attributed by its opener's `popup` event, emitted right after this one. A page
    // nobody opened (the browser's own) stays unowned; past the device cap it is closed.
    // Checked in the allocation chain: no tab of the session's own is half opened there.
    queueMicrotask(() => {
      void this.core.allocate(async () => {
        const id = this.core.ids.get(p);
        if (id === undefined || this.core.owners.has(id) || p.isClosed()) return;
        if (this.core.live().length > MAX_TABS) await p.close().catch(() => undefined);
      });
    });
  }

  get context(): BrowserContext {
    return this.core.ctx;
  }

  on(fn: (e: SessionEvent) => void): () => void {
    return this.core.on(fn);
  }

  loopbackPortsChanged(root: string): void {
    this.core.emit({ type: "loopback-ports-changed", root });
  }

  tabIdOf(page: Page): string {
    return this.core.tabIdOf(page);
  }

  /** The live page of a tab, if it is open (and not closing). */
  pageById(tabId: string | undefined): Page | undefined {
    return this.core.pageById(tabId);
  }

  /** A tab's owner, if it has one. */
  ownerOf(tabId: string): TabOwner | undefined {
    return this.core.ownerOf(tabId);
  }

  /** The conversations owning a tab now. */
  owningConversations(): string[] {
    return this.core.owningConversations();
  }

  /** The conversation's tabs in tab order. */
  tabsOf(conversationId: string): string[] {
    return this.core.tabsOf(conversationId);
  }

  /** How many tabs the conversation owns. */
  countOf(conversationId: string): number {
    return this.core.countOf(conversationId);
  }

  /** The conversation's active tab id, if it has a live one. */
  activeTabOf(conversationId: string): string | undefined {
    return this.core.activeTabOf(conversationId);
  }

  /** The conversation's active page, if it has one (never opens a tab). */
  currentPage(conversationId: string): Page | undefined {
    return this.core.currentPage(conversationId);
  }

  /** The order of the conversation's last acting request (higher: later; 0: never). */
  actedOrder(conversationId: string): number {
    return this.core.actedOrder(conversationId);
  }

  /** The tab's latest agent click, if any. */
  lastClickOf(tabId: string | undefined): { x: number; y: number; seq: number } | undefined {
    return this.core.lastClickOf(tabId);
  }

  /** Whether the tab is loading a document. */
  isLoading(tabId: string | undefined): boolean {
    return this.core.isLoading(tabId);
  }

  canTransfer(tabId: string): boolean {
    return this.core.canTransfer(tabId);
  }

  sharingChanged(): void {
    this.core.sharingChanged();
  }

  tabs(): (TabInfo & { owner?: string; root?: string; active: boolean })[] {
    return this.tabsCtrl.tabs();
  }

  lostTabs(): LostTab[] {
    return this.tabsCtrl.lostTabs();
  }

  /** Closes a tab on purpose (the agent's or a viewer's close). */
  closeTab(page: Page): Promise<void> {
    return this.tabsCtrl.closeTab(page);
  }

  /** Makes a tab the conversation's active tab (it must own it). */
  setActive(conversationId: string, tabId: string): void {
    this.tabsCtrl.setActive(conversationId, tabId);
  }

  pageFor(conversationId: string, root: string): Promise<Page> {
    return this.tabsCtrl.pageFor(conversationId, root);
  }

  /** Opens a new tab for the conversation (the caps apply) and makes it its active tab. */
  openTab(conversationId: string, root: string): Promise<Page> {
    return this.tabsCtrl.openTab(conversationId, root);
  }

  adopt(conversationId: string, root: string, tabId: string): "ok" | "in_use" | "cap" {
    return this.tabsCtrl.adopt(conversationId, root, tabId);
  }

  restoreTab(owner: TabOwner, url: string): Promise<string> {
    return this.tabsCtrl.restoreTab(owner, url);
  }

  closeConversation(conversationId: string): Promise<void> {
    return this.tabsCtrl.closeConversation(conversationId);
  }

  forgetTree(conversationId: string, also: readonly string[] = []): Promise<number> {
    return this.tabsCtrl.forgetTree(conversationId, also);
  }

  /** The held dialogs of a viewer's tree, in tab order. */
  dialogsOf(root: string): PendingDialogView[] {
    return this.dialogs.dialogsOf(root);
  }

  answerFromViewer(
    root: string,
    m: { id: unknown; action: unknown; text?: unknown; username?: unknown; password?: unknown },
  ): Promise<void> {
    return this.dialogs.answerFromViewer(root, m);
  }

  grantPermission(root: string, origin: unknown, permission: unknown): Promise<boolean> {
    return this.permissions.grantPermission(root, origin, permission);
  }

  /** The viewport of the shown tab, or desktop while waiting for a tab. */
  viewportFor(page: Page | undefined): ViewerViewport {
    return this.viewport.viewportFor(page);
  }

  savedViewport(conversationId: string): BrowserViewport | undefined {
    return this.viewport.savedViewport(conversationId);
  }

  restoreSavedViewport(conversationId: string, viewport: BrowserViewport): void {
    this.viewport.restoreSavedViewport(conversationId, viewport);
  }

  savedGeolocation(conversationId: string): GeolocationOverride | undefined {
    return this.viewport.savedGeolocation(conversationId);
  }

  restoreSavedGeolocation(conversationId: string, location: GeolocationOverride): void {
    this.viewport.restoreSavedGeolocation(conversationId, location);
  }

  locationEmulated(page: Page | undefined): boolean {
    return this.viewport.locationEmulated(page);
  }

  restoredViewport(page: Page | undefined): boolean {
    return this.viewport.restoredViewport(page);
  }

  /** Switch the person's tabs temporarily. Hand back restores each owner's own viewport. */
  setProfile(profile?: ViewportProfile): Promise<void> {
    return this.viewport.setProfile(profile);
  }

  capture(
    page: Page,
    opts: { maxBytes: number; maxScale?: number; fullPage?: boolean },
  ): Promise<JpegCapture | null> {
    return this.viewport.capture(page, opts);
  }

  touch(
    page: Page,
    kind: "start" | "move" | "end" | "cancel",
    points: { id: number; x: number; y: number }[],
    current: () => boolean,
    markDispatched: () => void,
  ): Promise<"local" | undefined> {
    return this.viewport.touch(page, kind, points, current, markDispatched);
  }

  note(text: string): void {
    this.core.note(text);
  }

  noteTo(conversationId: string | undefined, text: string): void {
    this.core.noteTo(conversationId, text);
  }

  pageInfo(
    page: Page,
  ): Promise<{ url: string; title: string; tabId: string; viewport?: BrowserViewport }> {
    return this.tracker.pageInfo(page);
  }

  tabById(tabId: string | undefined): Page {
    return this.core.tabById(tabId);
  }

  /** Brings a tab to the front of the window (only a viewer in control decides what is front). */
  bringToFront(tabId: string): Promise<void> {
    return this.tabsCtrl.bringToFront(tabId);
  }

  /** Navigates a tab for a viewer (address bar, back, forward, reload); never throws. */
  viewerNav(
    page: Page,
    nav: { url?: string; action?: "back" | "forward" | "reload" },
  ): Promise<void> {
    return this.navigation.viewerNav(page, nav);
  }

  watchStart(req: Extract<ToolRequest, { op: "watch_start" }>): WatchState {
    return this.waitCtrl.watchStart(req);
  }

  watchPoll(req: Extract<ToolRequest, { op: "watch_poll" }>): WatchState {
    return this.waitCtrl.watchPoll(req);
  }

  /**
   * The action queue a conversation's requests run in: one per conversation, so one
   * conversation's slow navigation does not stall another (ruling 7). Falling back to one
   * device-wide queue is returning a constant here.
   */
  private queueKey(conversationId: string): string {
    return conversationId;
  }

  /**
   * Runs `fn` one at a time with the conversation's other actions (`wait`, the tab list and adopt
   * run beside them).
   */
  private serial<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const key = this.queueKey(conversationId);
    const run = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    // an idle queue is dropped (the map stays bounded by the conversations with work queued)
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  /**
   * Runs a tool request of its conversation; never throws. `takenOver` is checked when a queued
   * request leaves the queue: a takeover that began while it waited refuses it. An action already
   * running is left to finish (stopping it halfway would leave the page in an unknown state).
   */
  async run(req: ToolRequest, opts: { takenOver?: () => boolean } = {}): Promise<ToolReply> {
    const conv = req.conversationId;
    // Notes that arrived with none of the conversation's requests in flight ride its next reply
    // (device notes ride the next reply of any conversation); a failed request puts them back.
    const lateOwn = this.core.unreported.get(conv) ?? [];
    this.core.unreported.delete(conv);
    const lateAll = this.core.unreportedAll.splice(0);
    const c: Collector = {
      conv,
      blocked: new Map(),
      probes: new Map(),
      notes: [...lateAll, ...lateOwn],
      pending: [],
      downloads: [],
    };
    this.core.collectors.add(c);
    const siteResult: { verify?: () => void } = {};
    let reply: ToolReply;
    try {
      const out = await this.executeRequest(req, opts, siteResult);
      if (req.op !== "dialog" && this.dialogs.dialogFor(conv) === undefined)
        await this.viewport.gate;
      await this.core.settleProbes(c);
      await this.files.settleDownloads(c);
      // from here on, notes go to later replies (none is lost between this one and the next)
      this.core.collectors.delete(c);
      reply = await this.buildSuccessReply(req, c, out);
      siteResult.verify?.();
    } catch (error) {
      await this.core.settleProbes(c);
      reply = buildErrorReply(this.resolveSiteError(error, siteResult), c);
      this.restoreUnreported(conv, lateOwn, lateAll);
    } finally {
      this.core.collectors.delete(c);
    }
    this.core.emit({ type: "state" });
    return reply;
  }

  private async executeRequest(
    req: ToolRequest,
    opts: { takenOver?: () => boolean },
    siteResult: { verify?: () => void },
  ): Promise<OpOutput> {
    const conv = req.conversationId;
    const execute = () =>
      this.interaction.exec(req, (verify) => {
        siteResult.verify = verify;
      });
    // Hand back runs before page actions, and so do the person's panel grants. Dialog answers
    // must pass a viewport change paused by the dialog they are answering.
    if (req.op !== "dialog") {
      await this.viewport.gate;
      await this.permissions.waitGate(req.rootConversationId);
    }
    await this.tabsCtrl.restoredTabsOf(conv);
    // an action on a tab a JS dialog blocks fails fast, before it waits on the queue
    this.dialogs.refuseIfBlocked(req);
    // the tab list and adopt only read and move what the session tracks: they answer while an
    // action runs (wait runs beside the queue too); a dialog answer must not wait behind the
    // action its dialog holds
    if (isBesideOp(req)) {
      const out =
        req.op === "wait" ? await this.dialogs.raceDialog(conv, req.op, execute) : await execute();
      return out ?? {};
    }
    const out = await this.serial(conv, () => {
      if (opts.takenOver?.() === true) throw new ActionError("taken_over", TAKEN_OVER_MESSAGE);
      this.dialogs.refuseIfBlocked(req);
      return this.dialogs.raceDialog(conv, req.op, execute, () => siteResult.verify !== undefined);
    });
    return out ?? {};
  }

  private async buildSuccessReply(
    req: ToolRequest,
    c: Collector,
    out: OpOutput,
  ): Promise<ToolReply> {
    const conv = req.conversationId;
    const page = this.core.currentPage(conv);
    if (page !== undefined && isActing(req)) {
      this.core.tabUsedAt.set(this.core.tabIdOf(page), this.core.clock.now());
      this.core.actedSeq.set(conv, ++this.core.actSeq);
    }
    // a verification page goes to the person, said first so the agent hands off
    // (not for the tab list or adopt, which run beside a navigation and only read the tabs)
    const skipVerify =
      page === undefined ||
      this.dialogs.blockingDialog(page) !== undefined ||
      req.op === "dialog" ||
      (req.op === "tabs" && (req.action === "list" || req.action === "adopt"));
    const verifying = skipVerify
      ? false
      : await this.tracker.checkVerification(page, this.core.tabIdOf(page));
    const text = [
      ...(verifying ? [VERIFICATION_NOTE] : []),
      ...c.notes,
      ...(c.probes.size > 0 ? [probeNote(c.probes)] : []),
      ...(out.text === undefined ? [] : [out.text]),
    ].join("\n");
    const dialog = this.dialogs.dialogFor(conv);
    return {
      ok: true,
      ...(page === undefined ? {} : { page: await this.tracker.pageInfo(page) }),
      blockedHosts: blockedHostsOf(c),
      ...(text === "" ? {} : { text }),
      ...(out.image === undefined ? {} : { image: out.image }),
      ...(out.watch === undefined ? {} : { watch: out.watch }),
      ...(dialog === undefined ? {} : { dialog }),
    };
  }

  private resolveSiteError(error: unknown, siteResult: { verify?: () => void }): unknown {
    try {
      siteResult.verify?.();
      return error;
    } catch (expired) {
      return expired;
    }
  }

  private restoreUnreported(conv: string, lateOwn: string[], lateAll: string[]): void {
    if (lateOwn.length > 0)
      this.core.unreported.set(conv, [...lateOwn, ...(this.core.unreported.get(conv) ?? [])]);
    this.core.unreportedAll.unshift(...lateAll);
  }

  /** Closes the browser (flushes the profile). */
  async close(): Promise<void> {
    this.core.watches.dispose();
    this.core.listeners.clear();
    this.files.dispose();
    await this.core.ctx.close().catch(() => undefined);
  }
}
