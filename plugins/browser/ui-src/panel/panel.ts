// The browser panel (browser use spec §8): the live view of the agent's browser in the
// conversation's right panel. It runs in the sandboxed embed iframe, so it talks to the host only
// through the embed bridge and to the plugin only through relative routes (`stream-ticket`,
// `network-hosts`, `handoff-answer`, `loopback-ports`, `site-grants`) plus the ticket's WebSocket.
// Every (re)connect rebuilds the whole UI from the daemon's first `state` message; nothing else
// survives an iframe remount (the opaque-origin sandbox has no usable storage). The host keeps the
// frame mounted across its full mode and tells the panel the mode it draws (`panel-mode` after
// `init` and on every change). Every viewer is the conversation owner's, so any panel is
// interactive while the person holds control, whichever panel took it (a compact one takes over
// inside its drawer, with a takeover bar for the phone viewport, the soft keyboard and hand back:
// dialogs spec §7.2); in the watch state (the agent drives) the panel is read-only, and the daemon
// drops input anyway. Takeover input (pointer, touch, cursor, keys, IME, paste) lives in input.ts.
// A page dialog the daemon holds shows as a box over the picture until it is answered (dialogs
// spec §8).
//
// Tabs are owned per conversation (tab ownership spec §5): the strip shows the tabs of this
// conversation's tree (its own first, then one "Sub-task" group per sub-agent conversation), and
// the shown tab is this viewer's own choice, which a click changes also in the watch state. Other
// trees' tabs are listed under "Other conversations", each movable here ("Move here", an adopt).
import { PanelCanvas } from "./canvas.js";
import { applyState, renderChrome, renderLoading, setLabels } from "./chrome.js";
import { PanelConnection } from "./connection.js";
import {
  applyTheme,
  DATABASE_PORTS,
  LOOPBACK_CLICK_GUARD_MS,
  letterbox,
  mapPoint,
  normalizeUrl,
  type Observer,
  PanelContext,
  type PanelOptions,
  PROTOCOL,
  type Rect,
} from "./context.js";
import { PanelGrants } from "./grants.js";
import { t } from "./i18n.js";
import { type InputController, mountInput } from "./input.js";
import { PanelOverlays } from "./overlays.js";
import { buildTabsMenuItems, closeMenu, openMenu, openOthers, renderTabs } from "./tabs-menu.js";

export type { PanelOptions, Rect };
export { DATABASE_PORTS, LOOPBACK_CLICK_GUARD_MS, letterbox, mapPoint };

interface PanelController {
  ctx: PanelContext;
  input: InputController;
  overlays: PanelOverlays;
  canvas: PanelCanvas;
  grants: PanelGrants;
  connection: PanelConnection;
  renderChrome(): void;
  takeover(): void;
  handback(): void;
  hostMode(next: boolean): void;
}

function wireToolbar(panel: PanelController): void {
  const { ctx, input } = panel;
  ctx.$("takeover").addEventListener("click", () => panel.takeover());
  ctx.$("verify-go").addEventListener("click", () => panel.takeover());
  ctx.$("tabsbtn").addEventListener("click", (e) => {
    // The tree's tabs by group (a pick shows the tab, also while watching), a new tab while in
    // control, then the other conversations' tabs to move here.
    const items = buildTabsMenuItems(ctx);
    if (items.length > 0) openMenu(ctx, e.currentTarget as HTMLElement, items);
  });
  ctx.$("others").addEventListener("click", (e) => openOthers(ctx, e.currentTarget as HTMLElement));
  ctx
    .$("empty-others")
    .addEventListener("click", (e) => openOthers(ctx, e.currentTarget as HTMLElement));
  ctx.$("more").addEventListener("click", (e) => {
    openMenu(ctx, e.currentTarget as HTMLElement, [
      { label: ctx.text("forward"), run: () => ctx.send({ t: "nav", action: "forward" }) },
      { label: ctx.text("reload"), run: () => ctx.send({ t: "nav", action: "reload" }) },
    ]);
  });
  ctx.$("handback").addEventListener("click", () => panel.handback());
  ctx.$("touch-handback").addEventListener("click", () => panel.handback());
  ctx.$("viewport-toggle").addEventListener("click", () => {
    if (!ctx.interactive()) return;
    ctx.$("phonehint").hidden = true;
    ctx.send({ t: "viewport", profile: ctx.viewport.mobile ? "desktop" : "phone" });
  });
  ctx.$("phonehint-go").addEventListener("click", () => {
    ctx.$("phonehint").hidden = true;
    if (ctx.interactive()) ctx.send({ t: "viewport", profile: "phone" });
  });
  ctx.$("keyboard").addEventListener("click", () => input.keyboard());
  ctx.$("back").addEventListener("click", () => ctx.send({ t: "nav", action: "back" }));
  ctx.$("forward").addEventListener("click", () => ctx.send({ t: "nav", action: "forward" }));
  ctx.$("reload").addEventListener("click", () => ctx.send({ t: "nav", action: "reload" }));
  ctx.url.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !ctx.interactive() || ctx.url.value.trim() === "") return;
    ctx.send({ t: "nav", url: normalizeUrl(ctx.url.value) });
    input.focus();
  });
}

function wireOverlaysAndBanners(panel: PanelController): void {
  const { ctx, overlays, grants, connection } = panel;
  ctx.$("pdialog-yes").addEventListener("click", () => overlays.answerDialog("accept"));
  ctx.$("pdialog-no").addEventListener("click", () => overlays.answerDialog("dismiss"));
  for (const id of ["pdialog-text", "pdialog-pass"]) {
    ctx.$(id).addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") overlays.answerDialog("accept");
    });
  }
  ctx.$("permission-allow").addEventListener("click", () => overlays.allowPermission());
  ctx.$("handoff-done").addEventListener("click", () => void grants.answerHandoff(true));
  ctx.$("handoff-cancel").addEventListener("click", () => void grants.answerHandoff(false));
  ctx.$("allow").addEventListener("click", () => void grants.allowHost());
  ctx.$("loopback-allow").addEventListener("click", () => void grants.allowLoopback());
  ctx.$("reconnect").addEventListener("click", () => connection.reconnect());
}

function wireWindowEvents(panel: PanelController): void {
  const { ctx, canvas, connection } = panel;
  ctx.doc.addEventListener("mousedown", (e) => {
    const m = ctx.$("menu");
    if (m.hidden || m.contains(e.target as Node)) return;
    if ((e.target as Element | null)?.closest?.("#tabsbtn, #more, #others, #empty-others")) return;
    closeMenu(ctx);
  });
  ctx.doc.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!ctx.$("menu").hidden) {
      closeMenu(ctx, ctx.$("menu").contains(ctx.doc.activeElement));
      return;
    }
    if (ctx.interactive()) panel.handback();
  });
  ctx.win.addEventListener("resize", () => {
    canvas.onBoxChange();
    if (ctx.sock === null || ctx.mode !== "live") return;
    panel.renderChrome();
    renderTabs(ctx);
  });
  const Ro = (ctx.win as unknown as { ResizeObserver?: new (cb: () => void) => Observer })
    .ResizeObserver;
  if (Ro !== undefined) new Ro(() => canvas.onBoxChange()).observe(ctx.stage);
  ctx.doc.addEventListener("visibilitychange", () => connection.onVisibilityChange());
}

function wireEmbedBridge(panel: PanelController): void {
  const { ctx, input, connection } = panel;
  ctx.win.addEventListener("message", (ev: MessageEvent) => {
    // Only the host page speaks the embed protocol (not a page this frame may embed).
    if (ev.source !== ctx.win.parent) return;
    const m = ev.data as Record<string, unknown> | null;
    if (m === null || typeof m !== "object" || m.protocol !== PROTOCOL) return;
    if (m.type === "init") {
      connection.acceptPair(m);
      ctx.locale = m.locale === "zh" ? "zh" : "en";
      applyTheme(ctx.doc, m.tokens, m.theme);
      setLabels(ctx, input.sink);
      panel.renderChrome();
      ctx.doc.body.setAttribute("data-ready", "");
      if (!ctx.started) {
        ctx.started = true;
        void connection.connect();
      }
    } else if (m.type === "token" && typeof m.token === "string") {
      connection.acceptPair(m);
    } else if (m.type === "theme") {
      applyTheme(ctx.doc, m.tokens, m.theme);
    } else if (m.type === "panel-mode" && typeof m.full === "boolean") {
      panel.hostMode(m.full);
    }
  });
}

function createPanelInput(ctx: PanelContext, overlays: PanelOverlays): InputController {
  return mountInput({
    window: ctx.win,
    view: ctx.view,
    stage: ctx.stage,
    send(message, frameSeq = ctx.displayedFrame) {
      if (frameSeq !== undefined && ctx.lastState !== null) {
        ctx.send({ ...message, frameSeq, controlEpoch: ctx.lastState.controlEpoch });
      } else {
        overlays.showDroppedInput(message.t, message.kind);
      }
    },
    frameSeq: () => ctx.displayedFrame,
    interactive: () => ctx.interactive(),
    toPage: (clientX, clientY) => {
      const r = ctx.view.getBoundingClientRect();
      return mapPoint(
        clientX - r.left,
        clientY - r.top,
        { x: 0, y: 0, w: r.width, h: r.height },
        ctx.viewport,
      );
    },
    label: t(ctx.locale, "view"),
  });
}

export function mountPanel(opts: PanelOptions): void {
  const ctx = new PanelContext(opts);
  const overlays = new PanelOverlays(ctx);
  const input = createPanelInput(ctx, overlays);
  const canvas = new PanelCanvas(ctx, {
    resetInput: (keepCursor) => input.reset(keepCursor),
    renderLoading: () => renderLoading(ctx, () => canvas.onBoxChange()),
    onFrameDrawn: () => input.frame(),
  });
  const doRenderChrome = (): void =>
    renderChrome(ctx, {
      syncInput: () => input.sync(),
      renderLoopbackStrip: () => grants.renderLoopbackStrip(),
      renderPorts: () => grants.renderPorts(),
      renderSiteGrants: () => grants.renderSiteGrants(),
      renderDialogBox: () => overlays.renderDialogBox(),
      renderPermission: () => overlays.renderPermission(),
      onBoxChange: () => canvas.onBoxChange(),
    });
  const takeover = (): void => {
    ctx.send({ t: "takeover" });
    // A phone takes over inside its drawer (the host keeps no full mode there).
    if (!ctx.compact()) ctx.askMode(true);
    input.focus();
    doRenderChrome();
  };
  const grants = new PanelGrants(ctx, {
    renderChrome: doRenderChrome,
    notice: (key, detail) => overlays.notice(key, detail),
    takeover,
  });
  const handback = (): void => {
    // The person's latest choice wins over an allow's pending reopen (which would take over again).
    ctx.pendingNav = null;
    input.reset();
    ctx.send({ t: "handback" });
    ctx.askMode(false);
    doRenderChrome();
    if (ctx.pendingHandoff !== null) void grants.answerHandoff(true);
  };
  const connection = new PanelConnection(ctx, {
    renderChrome: doRenderChrome,
    resetInput: () => input.reset(),
    onOpen: () => canvas.sizeMessage("hello"),
    onFrame: (frame) => void canvas.onFrame(frame),
    onState: (msg) => {
      applyState(ctx, msg, {
        resetInput: () => input.reset(),
        renderChrome: doRenderChrome,
        syncSize: () => canvas.syncSize(),
        syncDialogUrl: (activeUrl) => overlays.syncDialogUrl(activeUrl),
        reopenAllowed: (activeUrl) => grants.reopenAllowed(activeUrl),
        flashAt: (x, y) => overlays.flashAt(x, y),
      });
      // Each connection reads the conversation's open local ports once (a grant elsewhere, an
      // expiry, a restarted daemon).
      grants.readPortsIfNewSocket();
      void grants.readSiteGrants();
    },
    onCursor: (cursor) => input.cursor(cursor),
    onLoopbackPortsChanged: () => void grants.readPorts(),
    onBlocked: (msg) => {
      // A local port is the conversation's to open, never the device list's.
      if (msg.kind === "loopback" && typeof msg.port === "number") grants.showLoopback(msg);
      else {
        ctx.blockedHost = msg.host;
        ctx.blockedUrl = msg.url;
      }
      doRenderChrome();
    },
    onDialog: (msg) => overlays.showDialog(msg),
    onPermission: (msg) => overlays.showPermission(msg),
    onNotice: (code) => {
      // A refused "Move here": the tab's conversation is using it right now, or this
      // conversation keeps the most tabs it may.
      if (code === "tab_in_use") overlays.notice("tabInUse", "");
      else if (code === "tab_cap") overlays.notice("tabCap", "");
    },
    onInputDropped: (inputType, kind) => overlays.showDroppedInput(inputType, kind),
    onSocketClose: () => grants.onSocketClose(),
  });
  const panel: PanelController = {
    ctx,
    input,
    overlays,
    canvas,
    grants,
    connection,
    renderChrome: doRenderChrome,
    takeover,
    handback,
    hostMode(next: boolean) {
      if (next === ctx.full) return;
      ctx.full = next;
      canvas.onBoxChange();
    },
  };

  wireToolbar(panel);
  wireOverlaysAndBanners(panel);
  wireWindowEvents(panel);
  setLabels(ctx, input.sink);
  doRenderChrome();
  wireEmbedBridge(panel);
}
