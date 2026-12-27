// One viewer stream (spec §8): the shown tab's screencast at the viewer's size, paced by its
// acks (viewer-pacing.ts: frames kept small and few enough that input never waits long behind
// them) and capped in rate and message size; its input, address bar and tab actions, applied only
// while the person holds control (the watch state is read-only); the page's cursor under the
// pointer; takeover and hand back; and every state change, blocked host and dialog of its tree. A
// new viewer gets the full state at once (the panel remounts on expand and collapse, so the
// daemon is the source of truth).
//
// A viewer belongs to one conversation (the kernel's viewer context) and sees that conversation's
// tree (tab ownership spec §5): the tabs the tree's conversations own, grouped, plus the other
// trees' tabs in `otherTabs`. Its shown tab is a viewer-local choice: by default its own
// conversation's active tab, else the active tab of the tree's conversation that acted last; a
// new handoff of the tree shows the handoff's conversation's active tab; the person may choose any
// tab of the tree (`show`, also in the watch state). A viewer pins its own conversation and the
// owner of the tab it shows (they do not idle while it is open).

import type { BrowserSession, SessionEvent } from "./actions.js";
import type { ViewerIn } from "./protocol.js";
import type { Clock, DaemonState } from "./state.js";
import { ViewerInputController } from "./viewer/input.js";
import { ViewerScreencast } from "./viewer/screencast.js";
import { ViewerTreeState } from "./viewer/tree.js";
import {
  CURSOR_TIMEOUT_MS,
  sessionEventToViewerOut,
  VIEWER_PING_MS,
  type ViewerTransport,
} from "./viewer/types.js";

export { CURSOR_TIMEOUT_MS, VIEWER_PING_MS, type ViewerTransport };

export class ViewerSession {
  private readonly browser: BrowserSession;
  private readonly state: DaemonState;
  private readonly root: string;
  private readonly tree: ViewerTreeState;
  private readonly screencast: ViewerScreencast;
  private readonly input: ViewerInputController;
  private readonly unsubscribe: (() => void)[] = [];
  private started = false;
  private closed = false;
  private stateQueued = false;
  private lastControl: "agent" | "user" = "agent";

  constructor(opts: {
    browser: BrowserSession;
    state: DaemonState;
    conversationId: string;
    rootConversationId: string;
    transport: ViewerTransport;
    clock: Clock;
    frameMaxBytes: number;
  }) {
    this.browser = opts.browser;
    this.state = opts.state;
    this.root = opts.rootConversationId;
    this.tree = new ViewerTreeState({
      browser: opts.browser,
      state: opts.state,
      conversationId: opts.conversationId,
      rootConversationId: opts.rootConversationId,
      queueState: () => this.queueState(),
    });
    this.screencast = new ViewerScreencast({
      browser: opts.browser,
      transport: opts.transport,
      clock: opts.clock,
      frameMaxBytes: opts.frameMaxBytes,
      isClosed: () => this.closed,
      shownPage: () => this.tree.shownPage(),
      viewport: () => this.tree.viewport(),
      onAttach: (page, cdp) => this.input.attachCursor(page, cdp),
      onDetach: () => this.input.detachCursor(),
      onReleaseInput: () => this.input.releaseInput(),
    });
    this.input = new ViewerInputController({
      browser: opts.browser,
      state: opts.state,
      clock: opts.clock,
      isClosed: () => this.closed,
      attachedPage: () => this.screencast.attachedPage,
      shownPage: () => this.tree.shownPage(),
      viewport: () => this.tree.viewport(),
      inputTarget: (frameSeq) => this.screencast.inputTarget(frameSeq),
      concern: (tabId) => this.tree.concern(tabId),
      send: (m) => this.screencast.send(m),
    });
  }

  /**
   * Handles one viewer message; the first must be `hello`. It returns at once: screencast work runs
   * on its own chain and input (mouse, keys, address bar, tabs) on another, in order, so a slow
   * navigation or screenshot never holds back a takeover, hand back or frame ack.
   */
  handle(m: ViewerIn): void {
    if (this.closed) return;
    if (!this.started) {
      this.handleStart(m);
      return;
    }
    this.dispatchMessage(m);
  }

  /** Ends the viewer: stops its screencast and its subscriptions, and lets go of its pins. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.onCloseStart();
    this.tree.unpinAll();
    await this.input.releaseHeld();
    for (const u of this.unsubscribe.splice(0)) u();
    this.screencast.cancelTimers();
    await this.screencast.closeDetach();
  }

  private handleStart(m: ViewerIn): void {
    if (m.t !== "hello") return;
    this.started = true;
    this.screencast.setSize(m.maxWidth, m.maxHeight);
    this.lastControl = this.state.control;
    this.unsubscribe.push(
      this.browser.on((e) => this.onSession(e)),
      this.state.onChange(() => this.onControl()),
    );
    // a pending handoff of the tree is shown at once (the newest)
    this.tree.initHandoffs();
    this.sendState();
    this.screencast.startPing();
  }

  private dispatchMessage(m: ViewerIn): void {
    switch (m.t) {
      case "hello":
      case "resize":
        this.screencast.resize(m.maxWidth, m.maxHeight);
        return;
      case "frame-ack":
        this.screencast.onFrameAck(m.seq);
        return;
      case "pong":
        this.screencast.onPong(m.id);
        return;
      case "takeover":
        this.state.takeover(this.browser.owningConversations());
        return;
      case "handback":
        this.state.handback();
        return;
      case "mouse":
        this.input.handleMouse(m);
        return;
      case "key":
        this.input.handleKey(m);
        return;
      case "nav":
        this.handleNav(m);
        return;
      case "show":
        // a viewer-local choice, allowed in the watch state (no page input)
        if (typeof m.tabId === "string") this.tree.choose(m.tabId);
        return;
      case "dialog":
        this.handleDialog(m);
        return;
      case "permission":
        this.handlePermission(m);
        return;
      case "viewport":
        // in order with the person's input: touches sent before the switch keep their profile
        this.input.enqueue(() => this.browser.setProfile(m.profile));
        return;
      case "touch":
        this.input.handleTouch(m);
        return;
      case "tab":
        this.handleTab(m);
        return;
    }
  }

  private handleNav(m: Extract<ViewerIn, { t: "nav" }>): void {
    this.input.enqueue(async () => {
      let page = this.tree.shownPage();
      if (page === undefined) {
        // the tree has no tab yet: the address bar opens one for the viewer's conversation
        if (typeof m.url !== "string") return;
        page = await this.tree.openOwnTab();
        if (page === undefined) return;
      }
      this.tree.concern(this.browser.tabIdOf(page));
      await this.browser.viewerNav(page, {
        ...(typeof m.url === "string" ? { url: m.url } : {}),
        ...(m.action === undefined ? {} : { action: m.action }),
      });
    });
  }

  private handleDialog(m: Extract<ViewerIn, { t: "dialog" }>): void {
    // straight, not on the input chain: the person's own click that opened the dialog may
    // still wait there for this answer
    if (this.state.control !== "user") return;
    void this.browser.answerFromViewer(this.root, m).catch(() => undefined);
  }

  private handlePermission(m: Extract<ViewerIn, { t: "permission" }>): void {
    if (this.state.control !== "user" || m.allow !== true) return;
    void this.browser.grantPermission(this.root, m.origin, m.permission);
  }

  private handleTab(m: Extract<ViewerIn, { t: "tab" }>): void {
    if (m.action === "adopt") {
      // an ownership change, not page input: allowed in the watch state
      const notice = this.tree.adopt(m.tabId);
      if (notice !== undefined) this.screencast.send({ t: "notice", code: notice });
      return;
    }
    this.input.enqueue(async () => {
      try {
        if (m.action === "open") await this.tree.openOwnTab();
        else if (m.action === "switch" && m.tabId !== undefined) this.tree.switchTo(m.tabId);
        else if (m.action === "close" && m.tabId !== undefined && this.tree.inTree(m.tabId)) {
          this.tree.concern(m.tabId);
          await this.browser.closeTab(this.browser.tabById(m.tabId));
        }
      } catch {
        // a stale tab id or a cap: the next state message shows the real tabs
      }
    });
  }

  /**
   * Control or handoffs changed: a new state; input of the old control dropped; a new handoff of
   * the tree shows its conversation's active tab.
   */
  private onControl(): void {
    this.tree.syncHandoffs();
    const control = this.state.control;
    if (control !== this.lastControl) {
      this.lastControl = control;
      this.input.onControlChanged(control);
    }
    this.queueState();
  }

  private onSession(e: SessionEvent): void {
    if (e.type === "state") {
      this.queueState();
      return;
    }
    if (e.type === "active") {
      // the viewer follows its own agent's new active tab (a popup, a new tab, a switch), and the
      // agent whose tab it shows when that one moves on
      this.tree.onActiveTabChanged(e.conversationId);
      this.queueState();
      return;
    }
    if (e.root !== this.root) return;
    this.screencast.send(sessionEventToViewerOut(e));
  }

  /** Coalesces bursts of changes into one state message. */
  private queueState(): void {
    if (this.stateQueued) return;
    this.stateQueued = true;
    queueMicrotask(() => {
      this.stateQueued = false;
      this.sendState();
    });
  }

  private sendState(): void {
    if (this.closed) return;
    const { all, tree, shownChanged } = this.tree.refreshShown();
    if (shownChanged) {
      this.screencast.clearTargetFrame();
      this.input.onShownChanged();
    }
    this.tree.pinShownOwner();
    // the screencast follows the shown tab and the viewport profile
    const viewport = this.tree.viewport();
    this.screencast.syncAttachment(viewport, this.tree.shownId !== undefined);
    this.screencast.send(this.tree.buildStateMessage(all, tree, this.input.controlEpoch, viewport));
  }
}
