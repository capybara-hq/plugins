// JS dialogs (alert/confirm/prompt/beforeunload) and HTTP Basic authentication (dialogs spec §3-§5).

import type { Dialog, Page, Request, Response, Route } from "playwright-core";
import {
  AUTH_SIGN_IN_TEXT,
  blockedByDialogText,
  DEVTOOLS_OPS,
  type DialogKind,
  dialogMessageMatches,
  dialogQuote,
  type PendingDialogView,
  type ToolRequest,
} from "../protocol.js";
import type { SessionCore } from "./core.js";
import {
  ActionError,
  authChallenge,
  BLOCKED_OPS,
  blocks,
  clip,
  DIALOG_CHANGED_MESSAGE,
  DIALOG_PARK,
  docUrl,
  firstLine,
  type HeldDialog,
  isActing,
  isTimeout,
  MAX_DIALOG_CHARS,
  NO_DIALOG_MESSAGE,
  notYourTab,
  originOf,
  PAUSED_BY_DIALOG_MESSAGE,
  seqOf,
} from "./types.js";

/** Manages held JS/auth dialogs, HTTP Basic auth credentials and dialog-blocking rules. */
export class DialogsAuthController {
  /** The dialog each tab holds until answered (one per tab: JS dialogs are modal per page). */
  private readonly held = new Map<string, HeldDialog>();
  private dialogSeq = 0;
  /** Wakes a conversation's actions racing a dialog of its tabs (dialogs spec §3). */
  private readonly dialogWaiters = new Map<string, Set<() => void>>();
  /**
   * HTTP Basic credentials by exact origin, as the header value: typed by the person in the panel,
   * kept in this process's memory only, never in a reply, note, log, viewer message or file.
   */
  private readonly credentials = new Map<string, string>();
  /** Pages whose main frame got a sign-in challenge (a 401 with WWW-Authenticate). */
  private readonly challenged = new WeakSet<Page>();
  /** Requests the route signed (a 401 to one of them means the credentials are wrong). */
  private readonly signed = new WeakSet<Request>();

  constructor(
    private readonly core: SessionCore,
    private readonly refreshViewport: (page: Page) => void,
    private readonly viewerNav: (
      page: Page,
      nav: { url?: string; action?: "back" | "forward" | "reload" },
    ) => Promise<void>,
  ) {}

  /**
   * The credential route, installed for the session's lifetime (plugins#292): it signs the
   * requests {@link authHeaderFor} allows, and while any route exists Playwright answers every
   * site challenge itself, cancelling one no credentials match (the patched playwright-core,
   * patches/), so a page's fetch, XHR or subresource that gets a Basic challenge completes with
   * its 401 instead of hanging in the full build. Never fails the session.
   */
  async installAuthRoute(): Promise<void> {
    try {
      await this.core.ctx.route((u) => this.credentials.has(u.origin), this.onAuthRoute);
    } catch {
      // a closing browser: nothing to sign
    }
  }

  /**
   * A page dialog (dialogs spec §3): an alert only informs, so it is closed at once and noted; a
   * confirm, prompt or beforeunload is held until answered (by the person in control or the
   * agent's browser_dialog) and pins its tab. A dialog of an unowned page has nobody to answer it:
   * it gets the safe answer (dismissed; a beforeunload accepted), as before.
   */
  onDialog(page: Page, d: Dialog): void {
    const type = d.type();
    const id = this.core.tabIdOf(page);
    const o = this.core.owners.get(id);
    const message = clip(d.message(), MAX_DIALOG_CHARS);
    if (type === "alert") {
      d.accept().catch(() => undefined);
      this.core.noteTo(
        o?.owner,
        `The page showed an alert: ${JSON.stringify(dialogQuote(message))} (closed).`,
      );
      if (o !== undefined) this.core.emit({ type: "dialog", kind: "alert", message, root: o.root });
      return;
    }
    const kind: DialogKind = type === "confirm" || type === "prompt" ? type : "beforeunload";
    if (o === undefined) {
      (kind === "beforeunload" ? d.accept() : d.dismiss()).catch(() => undefined);
      return;
    }
    this.clearHeld(id);
    const view: PendingDialogView = {
      id: `d${++this.dialogSeq}`,
      tabId: id,
      kind,
      message,
      ...(kind === "prompt" ? { defaultValue: clip(d.defaultValue(), MAX_DIALOG_CHARS) } : {}),
    };
    this.held.set(id, { view, dialog: d, owner: o });
    this.core.usage.park(o.owner, o.root, { kind: DIALOG_PARK, key: view.id, tabId: id });
    // a held decision dialog ends a long wait on its tab (browser long waits spec §6.2)
    this.core.watches.dialog(id, message);
    this.wakeDialogWaiters(o.owner);
    this.core.emit({ type: "state" });
  }

  /** Clears a tab's held auth dialog when its main frame commits a different document. */
  clearAuthOnNavigation(tabId: string, frameUrl: string): void {
    // (not for the error page the full build commits for the refused challenge)
    const auth = this.held.get(tabId);
    if (
      auth?.view.kind === "auth" &&
      auth.atUrl !== docUrl(frameUrl) &&
      !frameUrl.startsWith("chrome-error:")
    )
      this.clearHeld(tabId);
  }

  /** Forgets the tab's held dialog (answered, its tab closed or navigated away) and its park. */
  clearHeld(tabId: string): void {
    const h = this.held.get(tabId);
    if (h === undefined) return;
    this.held.delete(tabId);
    if (h.view.kind !== "auth") {
      this.core.usage.unpark(h.owner.owner, DIALOG_PARK, h.view.id);
      const page = this.core.pageById(tabId);
      if (page !== undefined) this.refreshViewport(page);
    }
    this.core.emit({ type: "state" });
  }

  private wakeDialogWaiters(conversationId: string): void {
    for (const wake of [...(this.dialogWaiters.get(conversationId) ?? [])]) wake();
  }

  /** The held dialogs of a viewer's tree, in tab order. */
  dialogsOf(root: string): PendingDialogView[] {
    return this.core
      .live()
      .map(([id]) => this.held.get(id))
      .filter(
        (h): h is HeldDialog =>
          h !== undefined && this.core.owners.get(h.view.tabId)?.root === root,
      )
      .map((h) => h.view);
  }

  /** The pending dialog a reply of the conversation carries: its active tab's, else its newest. */
  dialogFor(conversationId: string): PendingDialogView | undefined {
    const active = this.core.activeTabOf(conversationId);
    const own = active === undefined ? undefined : this.held.get(active);
    if (own !== undefined) return own.view;
    let best: HeldDialog | undefined;
    for (const id of this.core.tabsOf(conversationId)) {
      const h = this.held.get(id);
      if (h !== undefined && (best === undefined || seqOf(h) > seqOf(best))) best = h;
    }
    return best?.view;
  }

  /** The JS dialog that blocks a page, if any. */
  blockingDialog(page: Page): PendingDialogView | undefined {
    const h = this.held.get(this.core.tabIdOf(page));
    return blocks(h) ? h.view : undefined;
  }

  /**
   * Refuses an operation a JS dialog on the conversation's active tab blocks (`dialog_open`). In a
   * one-process browser any held JS dialog stops every page: every acting request is refused (the
   * conversation's own dialog named, another conversation's never).
   */
  refuseIfBlocked(req: ToolRequest): void {
    const conv = req.conversationId;
    const activeHeld = this.held.get(this.core.activeTabOf(conv) ?? "");
    // the blocked tab's own snapshot reads no page (the dialog's text), and a switch only moves
    // the active tab
    const harmless =
      req.op === "wait" ||
      (req.op === "tabs" && req.action === "switch") ||
      (req.op === "snapshot" && blocks(activeHeld));
    if (this.core.singleProcess && isActing(req) && !harmless) {
      const own = this.dialogFor(conv);
      if (own !== undefined && own.kind !== "auth")
        throw new ActionError("dialog_open", blockedByDialogText(own));
      if ([...this.held.values()].some(blocks))
        throw new ActionError("failed", PAUSED_BY_DIALOG_MESSAGE);
    }
    if (!BLOCKED_OPS.has(req.op)) return;
    const tab = this.core.activeTabOf(conv);
    const h = tab === undefined ? undefined : this.held.get(tab);
    if (h !== undefined && (h.view.kind !== "auth" || DEVTOOLS_OPS.includes(req.op)))
      throw new ActionError("dialog_open", blockedByDialogText(h.view));
  }

  /**
   * Runs `fn` and resolves early (undefined) when a dialog opens on one of the conversation's
   * tabs: the request that opened it replies at once and frees its queue (dialogs spec §3, R4).
   * The action's promise is left to settle; a failure after the dialog is noted to the
   * conversation (a timeout of an action held by the dialog is no news).
   */
  async raceDialog<T>(
    conversationId: string,
    op: string,
    fn: () => Promise<T>,
    siteGrantUsed?: () => boolean,
  ): Promise<T | undefined> {
    let wake!: () => void;
    const opened = new Promise<"dialog">((r) => {
      wake = () => r("dialog");
    });
    const waiters = this.dialogWaiters.get(conversationId) ?? new Set();
    waiters.add(wake);
    this.dialogWaiters.set(conversationId, waiters);
    const done = fn();
    try {
      const out = await Promise.race([done, opened]);
      if (out !== "dialog") return out as T;
      done.catch((e: unknown) => {
        if (isTimeout(e)) return;
        // The next call may be after the grant's expiry. Do not carry protected output into it.
        if (siteGrantUsed?.() === true) {
          this.core.noteTo(
            conversationId,
            "The site action that opened a dialog failed afterwards. Check the page before retrying.",
          );
          return;
        }
        const why = e instanceof ActionError ? e.message : firstLine(e);
        this.core.noteTo(
          conversationId,
          `The ${op} that opened a dialog failed afterwards: ${why}`,
        );
      });
      return undefined;
    } finally {
      waiters.delete(wake);
      if (waiters.size === 0) this.dialogWaiters.delete(conversationId);
    }
  }

  /**
   * Answers a held dialog (dialogs spec §5): for the agent (`browser_dialog`) only on its own
   * tabs and only when `message` matches the dialog's quote. An auth dialog takes only `dismiss`
   * from the agent.
   */
  async dialogOp(req: Extract<ToolRequest, { op: "dialog" }>): Promise<{ text: string }> {
    const conv = req.conversationId;
    const h = [...this.held.values()].find((x) => x.view.id === req.dialogId);
    if (h === undefined || this.core.pageById(h.view.tabId) === undefined) {
      const any = this.core.tabsOf(conv).some((id) => this.held.has(id));
      throw new ActionError("failed", any ? DIALOG_CHANGED_MESSAGE : NO_DIALOG_MESSAGE);
    }
    if (this.core.owners.get(h.view.tabId)?.owner !== conv)
      throw new ActionError("failed", notYourTab(h.view.tabId));
    if (typeof req.message !== "string" || !dialogMessageMatches(req.message, h.view.message))
      throw new ActionError("failed", DIALOG_CHANGED_MESSAGE);
    const action = req.action === "accept" ? "accept" : "dismiss";
    if (h.view.kind === "auth") {
      if (action === "accept") throw new ActionError("failed", AUTH_SIGN_IN_TEXT);
      this.clearHeld(h.view.tabId);
      return { text: `Dismissed the sign-in request of ${h.view.origin ?? "the site"}.` };
    }
    await this.settleDialog(h, action, typeof req.text === "string" ? req.text : undefined);
    const name = h.view.kind === "beforeunload" ? "leave-page" : h.view.kind;
    return {
      text: `${action === "accept" ? "Accepted" : "Dismissed"} the ${name} dialog ${JSON.stringify(dialogQuote(h.view.message))}.`,
    };
  }

  /** Accepts or dismisses a held JS dialog and forgets it. */
  private async settleDialog(
    h: HeldDialog,
    action: "accept" | "dismiss",
    text: string | undefined,
  ): Promise<void> {
    this.clearHeld(h.view.tabId);
    const d = h.dialog;
    if (d === undefined) return;
    try {
      // a prompt accepted without text takes its default value, as a person pressing OK does
      if (action === "accept")
        await d.accept(h.view.kind === "prompt" ? (text ?? d.defaultValue()) : undefined);
      else await d.dismiss();
    } catch {
      // the page closed or moved on meanwhile: the dialog is gone either way
    }
  }

  /**
   * A viewer's answer to a held dialog of its tree (control is checked by the viewer). A stale id
   * or a dialog outside the tree changes nothing. An auth accept stores the credentials for the
   * dialog's origin (device-wide, memory only) and reloads the tab.
   */
  async answerFromViewer(
    root: string,
    m: { id: unknown; action: unknown; text?: unknown; username?: unknown; password?: unknown },
  ): Promise<void> {
    const h = [...this.held.values()].find((x) => x.view.id === m.id);
    if (h === undefined || this.core.owners.get(h.view.tabId)?.root !== root) return;
    const action = m.action === "accept" ? "accept" : "dismiss";
    if (h.view.kind !== "auth") {
      await this.settleDialog(h, action, typeof m.text === "string" ? m.text : undefined);
      return;
    }
    if (action === "dismiss") {
      this.clearHeld(h.view.tabId);
      return;
    }
    const origin = h.view.origin;
    if (origin === undefined || typeof m.username !== "string" || typeof m.password !== "string")
      return;
    this.signIn(origin, m.username, m.password);
    for (const [id, x] of [...this.held])
      if (x.view.kind === "auth" && x.view.origin === origin) this.clearHeld(id);
    const tabId = h.view.tabId;
    // the page that asked, opened again (the full build shows an error page in its place); the
    // note says what the site answered then, never that the user signed in before it did
    const page = this.core.pageById(tabId);
    if (page === undefined) {
      this.authNote(
        h.owner.owner,
        origin,
        "the user entered credentials, but the tab closed before the site answered.",
      );
      return;
    }
    await this.viewerNav(page, h.atUrl === undefined ? { action: "reload" } : { url: h.atUrl });
    this.authNote(h.owner.owner, origin, this.authOutcome(page, tabId, origin));
  }

  /**
   * What the site answered the credentials the person entered, after the tab loaded again with
   * them: rejected when the tab holds a new auth dialog for the origin, its document answered
   * 401 / 407 or the 401 to a signed request dropped them; accepted when the tab shows a document
   * of the origin with another status; unknown otherwise (the load failed or went elsewhere).
   */
  private authOutcome(page: Page, tabId: string, origin: string): string {
    const again = this.held.get(tabId);
    if (again?.view.kind === "auth" && again.view.origin === origin)
      return `the site rejected the credentials the user entered and asks to sign in again (dialog ${again.view.id}); ask the user to sign in again with browser_handoff, or dismiss the dialog.`;
    const status = this.core.docStatus.get(tabId);
    if (status === 401 || status === 407 || !this.credentials.has(origin))
      return `the site rejected the credentials the user entered${status === undefined ? "" : ` (status ${status})`}; ask the user to sign in again with browser_handoff.`;
    if (status !== undefined && !page.isClosed() && originOf(page.url()) === origin)
      return `the site accepted the credentials the user entered (status ${status}).`;
    return "the user entered credentials, but the page did not load, so whether the site accepted them is unknown; call browser_snapshot to check.";
  }

  /**
   * The outcome note of a sign-in to `origin` for a conversation: it replaces the outcome of an
   * earlier attempt for the same origin that no reply carried yet (each attempt says only what
   * the site answered last). Never carries the credentials.
   */
  private authNote(conversationId: string, origin: string, outcome: string): void {
    const prefix = `HTTP sign-in to ${origin}: `;
    const stale = (n: string) => n.startsWith(prefix);
    const waiting = this.core.unreported.get(conversationId);
    if (waiting !== undefined) {
      const kept = waiting.filter((n) => !stale(n));
      if (kept.length === 0) this.core.unreported.delete(conversationId);
      else this.core.unreported.set(conversationId, kept);
    }
    for (const c of this.core.collectors) {
      if (c.conv !== conversationId) continue;
      const kept = c.notes.filter((n) => !stale(n));
      c.notes.splice(0, c.notes.length, ...kept);
    }
    this.core.noteTo(conversationId, `${prefix}${outcome}`);
  }

  /**
   * A main-frame document answered 401: Chromium already cancelled the challenge and shows the
   * body. A Basic challenge becomes an auth dialog on the tab (unless a JS dialog is held there);
   * a 401 to a request the credentials signed means they are wrong: they are dropped. Another
   * scheme is noted as unsupported.
   */
  onUnauthorized(page: Page, id: string, r: Response): void {
    const origin = originOf(r.url());
    if (origin !== undefined && this.signed.has(r.request())) this.forgetCredentials(origin);
    const o = this.core.owners.get(id);
    if (origin === undefined || o === undefined) return;
    const header = r.headers()["www-authenticate"];
    if (header === undefined) return;
    this.challenged.add(page);
    const { scheme, realm } = authChallenge(header);
    if (scheme.toLowerCase() !== "basic") {
      this.core.noteTo(
        o.owner,
        `The site asks for ${clip(scheme, 40) || "an unknown"} sign-in, which the browser cannot do; ask the user how to continue.`,
      );
      return;
    }
    if (blocks(this.held.get(id))) return;
    this.clearHeld(id);
    this.held.set(id, {
      view: {
        id: `d${++this.dialogSeq}`,
        tabId: id,
        kind: "auth",
        message: `HTTP sign-in for ${origin}`,
        origin,
        realm,
      },
      dialog: undefined,
      owner: o,
      atUrl: docUrl(r.url()),
    });
    this.core.emit({ type: "state" });
  }

  /**
   * Whether a navigation failed on a sign-in challenge the tab's page got (an auth dialog, or the
   * note of an unsupported scheme): the full build fails such a navigation where the headless
   * shell shows the 401 body; the reply names the dialog or carries the note instead.
   */
  signInAsked(page: Page, e: unknown): boolean {
    return firstLine(e).includes("ERR_INVALID_AUTH_CREDENTIALS") && this.challenged.has(page);
  }

  /** Stores the person's credentials for exactly `origin` (memory only; the route signs). */
  private signIn(origin: string, username: string, password: string): void {
    this.credentials.set(
      origin,
      `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`,
    );
  }

  private forgetCredentials(origin: string): void {
    this.credentials.delete(origin);
  }

  private readonly onAuthRoute = async (route: Route): Promise<void> => {
    const r = route.request();
    const value = this.authHeaderFor(r);
    if (value === undefined) {
      await route.fallback().catch(() => undefined);
      return;
    }
    this.signed.add(r);
    await route
      .fallback({ headers: { ...r.headers(), authorization: value } })
      .catch(() => undefined);
  };

  /**
   * The Authorization value a request gets, only where a browser's own page would send it: a
   * request to the signed-in origin from a frame whose own document has that origin inside a page
   * whose top-level document has it too (an iframe's navigation: its parent frame's document), or
   * a top-level navigation to it that this page started from that origin or that the daemon runs
   * (the agent's or the person's address bar, history, reload). Never a service worker's request,
   * a cross-site page's or embedded cross-origin frame's request (fetch, image, form post), or a
   * redirect into the origin. A redirect out of the origin drops the header on every later hop
   * (the patched playwright-core, which replays a route's headers on redirects).
   */
  private authHeaderFor(r: Request): string | undefined {
    const origin = originOf(r.url());
    const value = origin === undefined ? undefined : this.credentials.get(origin);
    if (value === undefined || r.serviceWorker() !== null) return undefined;
    let frame: ReturnType<Request["frame"]>;
    try {
      frame = r.frame();
    } catch {
      return undefined;
    }
    const page = frame.page();
    const top = originOf(page.mainFrame().url());
    let root = r;
    for (let f = r.redirectedFrom(); f !== null; f = f.redirectedFrom()) root = f;
    if (originOf(root.url()) !== origin) return undefined;
    if (!r.isNavigationRequest()) {
      return top === origin && originOf(frame.url()) === origin ? value : undefined;
    }
    if (frame !== page.mainFrame()) {
      const parent = frame.parentFrame();
      return top === origin && parent !== null && originOf(parent.url()) === origin
        ? value
        : undefined;
    }
    if (top === origin || (this.core.ownNavs.get(page) ?? 0) > 0) return value;
    return undefined;
  }
}
