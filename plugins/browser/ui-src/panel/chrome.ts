// Static labels, status line, loading/idle/app layer machine, chrome controls, and state updates.
import { VIEWPORT, type ViewerTab } from "../../daemon/protocol.js";
import type { Layer, PanelContext, StateMessage } from "./context.js";
import type { StringKey } from "./i18n.js";
import { ICONS } from "./page.js";
import { othersLabel, renderTabs, renderUrl } from "./tabs-menu.js";

const STATIC_LABELS: readonly (readonly [string, StringKey])[] = [
  ["takeover", "takeover"],
  ["handback", "handback"],
  ["verify-title", "verifyTitle"],
  ["verify-body", "verifyBody"],
  ["verify-go", "verifyGo"],
  ["skeleton-status", "statusConnecting"],
  ["allow", "allow"],
  ["reconnect", "reconnect"],
  ["blocked-label", "blocked"],
  ["loopback-action-label", "loopbackAllow"],
  ["ports-label", "portsTitle"],
  ["site-grants-label", "siteGrantsTitle"],
  ["dialog-label", "dialog"],
  ["handoff-label", "handoff"],
  ["handoff-done", "handoffDone"],
  ["handoff-cancel", "handoffCancel"],
  ["permission-label", "permAsk"],
  ["permission-allow", "permAllow"],
  ["phonehint-text", "phoneHint"],
  ["phonehint-go", "phoneWidth"],
  ["keyboard", "keyboard"],
  ["touch-handback", "handback"],
];

const TOOLBAR_ARIA_LABELS: readonly (readonly [string, StringKey])[] = [
  ["back", "back"],
  ["forward", "forward"],
  ["reload", "reload"],
  ["more", "more"],
];

const EMPTY_STATE_KEYS: Record<string, [StringKey, StringKey]> = {
  empty: ["emptyTitle", "emptyBody"],
  offline: ["offlineTitle", "offlineBody"],
  error: ["errorTitle", "errorBody"],
  tree: ["treeEmptyTitle", "treeEmptyBody"],
};

export interface ChromeHooks {
  syncInput(): void;
  renderLoopbackStrip(): void;
  renderPorts(): void;
  renderSiteGrants(): void;
  renderDialogBox(): void;
  renderPermission(): void;
  onBoxChange(): void;
}

export interface ApplyStateHooks {
  resetInput(): void;
  renderChrome(): void;
  syncSize(): void;
  syncDialogUrl(activeUrl: string | undefined): void;
  reopenAllowed(activeUrl: string | undefined): void;
  flashAt(x: number, y: number): void;
}

export function setLabels(ctx: PanelContext, inputSink: HTMLTextAreaElement): void {
  for (const [id, key] of STATIC_LABELS) {
    ctx.$(id).textContent = ctx.text(key);
  }
  ctx.$("pdialog-user").setAttribute("aria-label", ctx.text("dlgUsername"));
  ctx.$("pdialog-user").setAttribute("placeholder", ctx.text("dlgUsername"));
  ctx.$("pdialog-pass").setAttribute("aria-label", ctx.text("dlgPassword"));
  ctx.$("pdialog-pass").setAttribute("placeholder", ctx.text("dlgPassword"));
  inputSink.setAttribute("aria-label", ctx.text("view"));
  ctx.$("lock").setAttribute("aria-label", ctx.text("secure"));
  ctx.$("lock").setAttribute("title", ctx.text("secure"));
  for (const [id, key] of TOOLBAR_ARIA_LABELS) {
    ctx.$(id).setAttribute("aria-label", ctx.text(key));
    ctx.$(id).setAttribute("title", ctx.text(key));
  }
  ctx.url.setAttribute("aria-label", ctx.text("address"));
  ctx.$("location-chip").title = ctx.text("locationEmulated");
  ctx.$("location-chip").setAttribute("aria-label", ctx.text("locationEmulated"));
  ctx.view.setAttribute("aria-label", ctx.text("view"));
  ctx.doc.title = ctx.text("title");
  ctx.doc.documentElement.lang = ctx.locale;
}

interface StatusView {
  tone: "agent" | "user" | "quiet";
  icon: string;
  lead: StringKey | null;
  detail: StringKey | null;
  waitingDetail: string | null;
}

function resolveAgentStatus(ctx: PanelContext): StatusView {
  const loading = ctx.lastState?.loading === true;
  let lead: StringKey = "statusAgent";
  let detail: StringKey | null = null;
  let waitingDetail: string | null = null;
  if (loading) detail = "statusLoading";
  else if (ctx.lastState?.restoredViewport === true) detail = "statusViewportRestored";
  const waiting = ctx.lastState?.waiting;
  if (waiting !== undefined && !loading) {
    lead = "statusWaiting";
    const until = new Date(waiting.until);
    const time = Number.isNaN(until.getTime())
      ? ""
      : ` (${ctx.text("statusWaitingUntil")} ${until.toLocaleTimeString(ctx.locale, { hour: "2-digit", minute: "2-digit" })})`;
    waitingDetail = `${waiting.label}${time}`;
  }
  return {
    tone: "agent",
    icon: loading ? ICONS.spin : ICONS.dot,
    lead,
    detail,
    waitingDetail,
  };
}

function resolveStatusView(ctx: PanelContext): StatusView {
  if (ctx.mode === "connecting") {
    return { tone: "quiet", icon: "", lead: "statusConnecting", detail: null, waitingDetail: null };
  }
  if (ctx.mode !== "live") {
    return { tone: "quiet", icon: "", lead: null, detail: null, waitingDetail: null };
  }
  if (ctx.control === "user") {
    if (ctx.interactive()) {
      return {
        tone: "user",
        icon: ICONS.hand,
        lead: "statusUser",
        detail: "statusUserDetail",
        waitingDetail: null,
      };
    }
    return {
      tone: "quiet",
      icon: "",
      lead: "statusUserElsewhere",
      detail: null,
      waitingDetail: null,
    };
  }
  return resolveAgentStatus(ctx);
}

function formatStatusDetail(
  ctx: PanelContext,
  waitingDetail: string | null,
  detail: StringKey | null,
): string {
  if (waitingDetail !== null) return ` · ${waitingDetail}`;
  if (detail !== null) return ` · ${ctx.text(detail)}`;
  return "";
}

/** The status line: an icon, a lead and a detail, in one fixed-height line. */
export function renderStatus(ctx: PanelContext): void {
  const el = ctx.$("status");
  el.setAttribute("data-control", ctx.control);
  const view = resolveStatusView(ctx);
  el.setAttribute("data-tone", view.tone);
  ctx.$("status-icon").innerHTML = view.icon;
  ctx.$("status-lead").textContent = view.lead === null ? "" : ctx.text(view.lead);
  ctx.$("status-detail").textContent = formatStatusDetail(ctx, view.waitingDetail, view.detail);
}

/**
 * Which of the three layers shows; each is the whole panel and only one is visible:
 * - `idle`: no browser to show (not running, offline, error): the centred idle state alone,
 *   with no tabs, toolbar or status line (nothing to navigate);
 * - `skeleton`: a connection on its way (or live without its first frame yet);
 * - `app`: the live panel, once the browser's state and its first frame are there.
 * A browser that comes up from the idle state (a quiet look found it) keeps the idle state until
 * its first frame and then switches once to the live panel, as from the skeleton; so does a tree
 * that gets its first tab while its empty state shows (an idle layer too). A reconnect from the
 * tree's empty state (a stream that ended, a hidden tab coming back) keeps that state, not the
 * skeleton, until the new connection says otherwise.
 */
export function renderLoading(ctx: PanelContext, onBoxChange: () => void): void {
  const idleMode =
    ctx.mode === "empty" || ctx.mode === "offline" || ctx.mode === "error" || ctx.treeEmpty();
  let next: Layer;
  if (idleMode) next = "idle";
  else if (ctx.mode === "live" && ctx.image !== null) next = "app";
  else if (ctx.mode === "live" && ctx.layer === "idle") next = "idle";
  // A reconnect from the tree's empty state keeps showing it (there is no page to wait for).
  else if (ctx.mode === "connecting" && ctx.layer === "idle" && ctx.treeIdle) next = "idle";
  else next = "skeleton";
  ctx.treeIdle = next === "idle" && (ctx.treeEmpty() || (ctx.treeIdle && !idleMode));
  ctx.layer = next;
  ctx.$("app").toggleAttribute("data-loading", next === "skeleton");
  ctx.$("app").toggleAttribute("data-idle", next === "idle");
  ctx.$("skeleton").hidden = next !== "skeleton";
  ctx.$("empty").hidden = next !== "idle";
  if (next === "app") onBoxChange();
}

function renderLocalUnreachable(
  ctx: PanelContext,
  isLive: boolean,
  active: ViewerTab | undefined,
): void {
  const unreachablePort = isLive ? active?.unreachableLocalPort : undefined;
  ctx.$("local-unreachable-title").textContent =
    unreachablePort === undefined
      ? ""
      : ctx.text("localUnreachableTitle").replace("{port}", String(unreachablePort));
  ctx.$("local-unreachable-body").textContent = ctx.text("localUnreachableBody");
  ctx.$("local-unreachable").hidden = unreachablePort === undefined;
}

function renderEmptyState(ctx: PanelContext): void {
  const showEmpty = ctx.mode === "empty" || ctx.mode === "offline" || ctx.mode === "error";
  ctx.$("reconnect").hidden = !showEmpty;
  const k = EMPTY_STATE_KEYS[ctx.treeEmpty() ? "tree" : ctx.mode];
  // The tree's empty state lists other conversations' pages (to move one here), never shows one.
  const emptyOthers = ctx.$("empty-others");
  emptyOthers.hidden = !ctx.treeEmpty() || ctx.otherTabs.length === 0;
  emptyOthers.textContent = othersLabel(ctx);
  if (k !== undefined) {
    ctx.$("empty-title").textContent = ctx.text(k[0]);
    ctx.$("empty-body").textContent = ctx.text(k[1]);
  }
}

export function renderChrome(ctx: PanelContext, hooks: ChromeHooks): void {
  // The watch state is read-only: navigation and tabs only while the person drives.
  const readOnly = !ctx.interactive();
  const isLive = ctx.mode === "live";
  // A compact or touch screen hands back from the takeover bar.
  const bar = isLive && ctx.control === "user" && (ctx.compact() || ctx.coarse());
  ctx.$("touchbar").hidden = !bar;
  ctx.$("viewport-toggle").textContent = ctx.text(
    ctx.viewport.mobile ? "desktopWidth" : "phoneWidth",
  );
  ctx.$("takeover").hidden = !isLive || ctx.control === "user";
  ctx.$("handback").hidden = !isLive || ctx.control !== "user" || bar;
  // The takeover slot stays reserved unless hand back takes it.
  ctx.$("takeover").toggleAttribute("data-gone", isLive && ctx.control === "user");
  // The active tab shows a verification page (the daemon's tab blocker, cleared on its next
  // navigation).
  const active = ctx.tabs.find((x) => x.active);
  const verifying = isLive && ctx.control === "agent" && active?.blocker?.kind === "verification";
  ctx.$("verify").hidden = !verifying;
  renderLocalUnreachable(ctx, isLive, active);
  // One primary action: while a verification waits, take over steps back.
  ctx.$("takeover").className = verifying ? "secondary" : "primary";
  ctx.$("handoff").hidden = ctx.pendingHandoff === null || verifying;
  ctx.$("status").hidden = verifying || ctx.pendingHandoff !== null;
  ctx.$("stage").setAttribute("data-control", isLive ? ctx.control : "agent");
  ctx.$("field").toggleAttribute("data-edit", ctx.interactive());
  for (const id of ["back", "forward", "reload"]) {
    ctx.$<HTMLButtonElement>(id).disabled = readOnly;
  }
  ctx.$<HTMLButtonElement>("more").disabled = readOnly;
  ctx.url.readOnly = readOnly;
  hooks.syncInput();
  ctx.$("lock").hidden = !isLive || ctx.lastState?.secure !== true;
  renderEmptyState(ctx);
  ctx.$("blocked").hidden = ctx.blockedHost === "";
  ctx.$("blocked-host").textContent = ctx.blockedHost;
  hooks.renderLoopbackStrip();
  hooks.renderPorts();
  hooks.renderSiteGrants();
  if (!isLive || ctx.control !== "user" || ctx.viewport.mobile) ctx.$("phonehint").hidden = true;
  hooks.renderDialogBox();
  hooks.renderPermission();
  renderStatus(ctx);
  renderLoading(ctx, hooks.onBoxChange);
}

function syncViewportAndChips(ctx: PanelContext, s: StateMessage): void {
  if (s.viewport !== undefined) ctx.viewport = s.viewport;
  const viewportChip = ctx.$("viewport-chip");
  viewportChip.hidden =
    ctx.tabs.length === 0 ||
    (ctx.viewport.width === VIEWPORT.width &&
      ctx.viewport.height === VIEWPORT.height &&
      !ctx.viewport.mobile);
  viewportChip.textContent = `${ctx.viewport.width}×${ctx.viewport.height}`;
  ctx.$("location-chip").hidden = s.locationEmulated !== true;
}

function syncControlTransition(ctx: PanelContext, nextControl: "agent" | "user"): void {
  const was = ctx.control;
  ctx.control = nextControl;
  // The take over ended elsewhere (another panel handed back, the agent resumed): leave full.
  if (ctx.full && was === "user" && ctx.control === "agent") ctx.askMode(false);
  if (ctx.control === "agent") ctx.phoneHinted = false;
  // A phone screen that just took over: suggest the phone width once (never switched for the
  // person: a switch reflows the page).
  if (
    was === "agent" &&
    ctx.control === "user" &&
    ctx.compact() &&
    !ctx.viewport.mobile &&
    !ctx.phoneHinted
  ) {
    ctx.phoneHinted = true;
    ctx.$("phonehint").hidden = false;
  }
  // An allow's pending reopen no longer takes over again on this connection's successors.
  if (was === "user" && ctx.control === "agent" && ctx.pendingNav?.sentOn === ctx.sock) {
    ctx.pendingNav = null;
  }
}

function handleLastClick(
  ctx: PanelContext,
  click: StateMessage["lastClick"],
  flashAt: (x: number, y: number) => void,
): void {
  if (click === undefined) {
    ctx.seenClick ??= 0;
    return;
  }
  const fresh = ctx.seenClick !== undefined && click.seq > ctx.seenClick;
  ctx.seenClick = Math.max(ctx.seenClick ?? 0, click.seq);
  if (fresh) flashAt(click.x, click.y);
}

export function applyState(ctx: PanelContext, s: StateMessage, hooks: ApplyStateHooks): void {
  if (
    ctx.lastState?.shown !== s.shown ||
    ctx.lastState?.controlEpoch !== s.controlEpoch ||
    ctx.lastState?.control !== s.control
  ) {
    hooks.resetInput();
  }
  ctx.lastState = s;
  // The banner shows the tree's newest handoff (a sub-agent's too).
  ctx.pendingHandoff = s.handoffs.at(-1) ?? null;
  ctx.$("handoff").hidden = ctx.pendingHandoff === null;
  ctx.$("handoff-message").textContent = ctx.pendingHandoff?.message ?? "";
  ctx.tabs = s.tabs;
  ctx.otherTabs = s.otherTabs;
  syncViewportAndChips(ctx, s);
  // The tree lost its last tab: its next first tab starts from the idle layer, not a stale frame.
  if (ctx.tabs.length === 0) {
    ctx.image = null;
    ctx.displayedFrame = undefined;
  }
  syncControlTransition(ctx, s.control);
  const active = ctx.tabs.find((x) => x.active);
  if (ctx.doc.activeElement !== ctx.url) ctx.url.value = active?.url ?? "";
  renderUrl(ctx, active?.url ?? "");
  renderTabs(ctx);
  hooks.renderChrome();
  // The frame budget follows control (the full viewport while the person drives): the hello
  // was sized before this connection's first state, so compare with what was sent.
  hooks.syncSize();
  // A dialog strip goes with the page that showed it.
  hooks.syncDialogUrl(active?.url);
  hooks.reopenAllowed(active?.url);
  handleLastClick(ctx, s.lastClick, hooks.flashAt);
}
