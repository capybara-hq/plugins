// Conversation-tree tab selection, grouping, conversation pinning, handoff tracking, and state
// snapshot construction for a viewer stream.

import type { Page } from "playwright-core";
import { type BrowserSession, isStartBlank } from "../actions.js";
import type { ViewerOut, ViewerTab } from "../protocol.js";
import type { DaemonState } from "../state.js";
import { handoffKey } from "./types.js";

export type BrowserTab = ReturnType<BrowserSession["tabs"]>[number];

export interface TreeStateDeps {
  browser: BrowserSession;
  state: DaemonState;
  conversationId: string;
  rootConversationId: string;
  queueState(): void;
}

function toViewerTab(t: BrowserTab, group: string, active: boolean): ViewerTab {
  return {
    id: t.id,
    title: t.title,
    url: t.url,
    active,
    group,
    ...(t.blocker === undefined ? {} : { blocker: t.blocker }),
    ...(t.unreachableLocalPort === undefined
      ? {}
      : { unreachableLocalPort: t.unreachableLocalPort }),
    ...(t.favicon === undefined ? {} : { favicon: t.favicon }),
    ...(t.loading === true ? { loading: true as const } : {}),
  };
}

/**
 * Tracks a viewer's conversation tree: shown tab choice, conversation pins, tab group keys,
 * handoff awareness, tab ownership actions, and full state payload assembly.
 */
export class ViewerTreeState {
  private readonly browser: BrowserSession;
  private readonly state: DaemonState;
  /** The viewer's conversation and the root of its tree (from the kernel's viewer context). */
  private readonly conv: string;
  private readonly root: string;
  private readonly queueState: () => void;
  /** The tab the person (or a new handoff) chose to show; cleared when it leaves the tree. */
  private choice: string | undefined;
  /** The tab shown now (computed with every state). */
  private shown: string | undefined;
  /** The other conversation the viewer pins because it shows one of its tabs. */
  private pinnedOwner: string | undefined;
  /** Group keys of the tree's other conversations, in order of first appearance. */
  private readonly groups = new Map<string, string>();
  /** The tree's handoffs seen so far (a new one moves the shown tab to its conversation). */
  private seenHandoffs = new Set<string>();

  constructor(deps: TreeStateDeps) {
    this.browser = deps.browser;
    this.state = deps.state;
    this.conv = deps.conversationId;
    this.root = deps.rootConversationId;
    this.queueState = deps.queueState;
    // the viewer's own conversation does not idle while the viewer is open
    this.state.pin(this.conv, this.root);
  }

  get shownId(): string | undefined {
    return this.shown;
  }

  /** Records pending handoffs at hello time and selects the newest handoff's active tab. */
  initHandoffs(): void {
    const pending = this.state.handoffs(this.root);
    this.seenHandoffs = new Set(pending.map(handoffKey));
    const newest = pending.at(-1);
    if (newest !== undefined) this.choice = this.browser.activeTabOf(newest.conversationId);
  }

  /** Moves the shown tab when a new handoff appears in the tree. */
  syncHandoffs(): void {
    const pending = this.state.handoffs(this.root);
    const fresh = pending.filter((h) => !this.seenHandoffs.has(handoffKey(h))).at(-1);
    this.seenHandoffs = new Set(pending.map(handoffKey));
    if (fresh !== undefined) {
      const tab = this.browser.activeTabOf(fresh.conversationId);
      if (tab !== undefined) this.choice = tab;
    }
  }

  /** Whether a tab belongs to the viewer's tree. */
  inTree(tabId: string): boolean {
    return (
      this.browser.ownerOf(tabId)?.root === this.root && this.browser.pageById(tabId) !== undefined
    );
  }

  /** The shown tab's page, if the tree has one. */
  shownPage(): Page | undefined {
    return this.browser.pageById(this.shown);
  }

  viewport(): ReturnType<BrowserSession["viewportFor"]> {
    return this.browser.viewportFor(this.shownPage());
  }

  /** The person used a tab during the takeover: its owner gets the hand back note. */
  concern(tabId: string | undefined): void {
    if (tabId === undefined) return;
    this.state.concern(this.browser.ownerOf(tabId)?.owner);
  }

  /** Applies a viewer-local tab choice (allowed in the watch state). */
  choose(tabId: string): void {
    if (this.inTree(tabId)) {
      this.choice = tabId;
      this.queueState();
    }
  }

  /**
   * A tab the person opens: owned by the viewer's conversation, made its active tab and shown
   * (the caps apply; a refusal opens nothing).
   */
  async openOwnTab(): Promise<Page | undefined> {
    try {
      // the conversation's first tab may be the unowned blank one, as for the tool's open
      const page =
        this.browser.countOf(this.conv) === 0
          ? await this.browser.pageFor(this.conv, this.root)
          : await this.browser.openTab(this.conv, this.root);
      this.state.concern(this.conv);
      this.choice = undefined;
      this.queueState();
      return page;
    } catch {
      return undefined;
    }
  }

  /**
   * Shows a tab of the tree and brings it to the front (a viewer in control decides what is
   * front). A tab of the viewer's own conversation also becomes its active tab (the person chose
   * it); another conversation's tab changes only the shown tab, never that agent's active tab.
   */
  switchTo(tabId: string): void {
    if (!this.inTree(tabId)) return;
    if (this.browser.ownerOf(tabId)?.owner === this.conv) {
      this.browser.setActive(this.conv, tabId);
      this.choice = undefined;
    } else this.choice = tabId;
    void this.browser.bringToFront(tabId);
    this.queueState();
  }

  /**
   * Moves another tree's tab (or an unowned one) to the viewer's conversation, as the tool's adopt;
   * a tab of the viewer's own tree is ignored (inside the tree the person drives tabs without
   * moving them). Returns a notice code when refused.
   */
  adopt(tabId: string | undefined): "tab_in_use" | "tab_cap" | undefined {
    if (typeof tabId !== "string" || this.browser.pageById(tabId) === undefined) return undefined;
    if (this.browser.ownerOf(tabId)?.root === this.root) return undefined;
    let result: "ok" | "in_use" | "cap";
    try {
      result = this.browser.adopt(this.conv, this.root, tabId);
    } catch {
      return undefined;
    }
    if (result === "in_use") return "tab_in_use";
    if (result === "cap") return "tab_cap";
    this.choice = undefined;
    this.queueState();
    return undefined;
  }

  /** Follows the viewer's own agent or the owner of the currently shown tab when it changes tab. */
  onActiveTabChanged(conversationId: string): void {
    if (conversationId === this.conv) this.choice = undefined;
    else if (this.shown !== undefined && this.browser.ownerOf(this.shown)?.owner === conversationId)
      this.choice = this.browser.activeTabOf(conversationId);
  }

  /** Recomputes the shown tab from the current tab list and reports whether it changed. */
  refreshShown(): { all: BrowserTab[]; tree: BrowserTab[]; shownChanged: boolean } {
    const all = this.browser.tabs();
    const tree = all.filter((t) => t.root === this.root);
    const shown = this.computeShown(tree);
    const shownChanged = this.shown !== shown;
    if (shownChanged) this.shown = shown;
    return { all, tree, shownChanged };
  }

  /** Pins the owner of the shown tab (besides the viewer's own conversation). */
  pinShownOwner(): void {
    const owner = this.shown === undefined ? undefined : this.browser.ownerOf(this.shown);
    const next = owner === undefined || owner.owner === this.conv ? undefined : owner.owner;
    if (next === this.pinnedOwner) return;
    if (next !== undefined && owner !== undefined) this.state.pin(next, owner.root);
    if (this.pinnedOwner !== undefined) this.state.unpin(this.pinnedOwner);
    this.pinnedOwner = next;
  }

  /** Releases all conversation pins held by this viewer. */
  unpinAll(): void {
    this.state.unpin(this.conv);
    if (this.pinnedOwner !== undefined) this.state.unpin(this.pinnedOwner);
    this.pinnedOwner = undefined;
  }

  buildStateMessage(
    all: BrowserTab[],
    tree: BrowserTab[],
    controlEpoch: number,
    viewport: ReturnType<BrowserSession["viewportFor"]>,
  ): ViewerOut {
    const order = new Map<string, number>([["own", 0]]);
    const tabs: ViewerTab[] = tree.map((t) => {
      const group = this.groupOf(t.owner);
      if (!order.has(group)) order.set(group, order.size);
      return toViewerTab(t, group, t.id === this.shown);
    });
    // the own group first, then each other group in order of first appearance (a stable sort)
    tabs.sort((a, b) => (order.get(a.group) ?? 0) - (order.get(b.group) ?? 0));
    const shownTab = tree.find((t) => t.id === this.shown);
    const last = this.browser.lastClickOf(this.shown);
    // the newest pending long wait of the tree (the panel's status line)
    const waiting = this.browser.watches.waitingOf(this.root);
    const page = this.shownPage();
    return {
      t: "state",
      tabs,
      ...(this.shown === undefined ? {} : { shown: this.shown }),
      otherTabs: all
        .filter((t) => t.root !== this.root && this.browser.canTransfer(t.id) && !isStartBlank(t))
        .map((t) => ({ id: t.id, title: t.title, url: t.url })),
      loading: this.browser.isLoading(this.shown),
      secure: shownTab?.url.startsWith("https:") ?? false,
      control: this.state.control,
      controlEpoch,
      ...(last === undefined ? {} : { lastClick: last }),
      handoffs: this.state.handoffs(this.root).map((h) => ({
        callId: h.callId,
        conversationId: h.conversationId,
        message: h.message,
        tabIds: this.browser.tabsOf(h.conversationId),
      })),
      ...(waiting === undefined
        ? {}
        : { waiting: { label: waiting.label.slice(0, 200), until: waiting.until } }),
      dialogs: this.browser.dialogsOf(this.root),
      viewport,
      locationEmulated: this.browser.locationEmulated(page),
      restoredViewport: this.browser.restoredViewport(page),
    };
  }

  /**
   * The tab to show: the chosen one while it is in the tree; else the viewer's conversation's
   * active tab; else the active tab of the tree's conversation that acted last; else the tree's
   * first tab; none when the tree owns no tab.
   */
  private computeShown(tree: { id: string; owner?: string }[]): string | undefined {
    if (this.choice !== undefined && tree.some((t) => t.id === this.choice)) return this.choice;
    this.choice = undefined;
    const own = this.browser.activeTabOf(this.conv);
    if (own !== undefined) return own;
    let best: { tab: string; order: number } | undefined;
    for (const owner of new Set(tree.map((t) => t.owner))) {
      if (owner === undefined) continue;
      const tab = this.browser.activeTabOf(owner);
      const order = this.browser.actedOrder(owner);
      if (tab !== undefined && (best === undefined || order > best.order)) best = { tab, order };
    }
    return best?.tab ?? tree[0]?.id;
  }

  private groupOf(owner: string | undefined): string {
    if (owner === this.conv || owner === undefined) return "own";
    let g = this.groups.get(owner);
    if (g === undefined) {
      g = `sub${this.groups.size + 1}`;
      this.groups.set(owner, g);
    }
    return g;
  }
}
