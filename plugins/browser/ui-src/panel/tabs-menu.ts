// Tab strip, tab icons, narrow-panel menus ("Other conversations", tabs, more), and URL bar rendering.
import type { ViewerTab } from "../../daemon/protocol.js";
import { isIconDataUrl } from "../../daemon/protocol.js";
import { hostOf, type MenuItem, type PanelContext } from "./context.js";
import { ICONS } from "./page.js";

/** A blank tab (`about:blank`, left after the last one closed) reads as a new tab. */
export function tabName(ctx: PanelContext, tab: { title: string; url: string }): string {
  if (tab.title !== "") return tab.title;
  if (tab.url === "about:blank") return ctx.text("newTab");
  return tab.url;
}

/** The tree's other groups in strip order. */
export function subGroups(tabs: readonly ViewerTab[]): string[] {
  return [...new Set(tabs.map((x) => x.group).filter((g) => g !== "own"))];
}

/**
 * "Sub-task", numbered only while the tree has more than one (no conversation names). The number
 * comes from the daemon's group key (`sub<n>`, stable for the viewer's lifetime), so a group keeps
 * its number when an earlier one closes.
 */
export function groupLabel(ctx: PanelContext, group: string, subs: readonly string[]): string {
  if (subs.length <= 1) return ctx.text("subTask");
  const n = /^sub(\d+)$/.exec(group)?.[1];
  return n === undefined ? ctx.text("subTask") : `${ctx.text("subTask")} ${n}`;
}

export function othersLabel(ctx: PanelContext): string {
  return `${ctx.text("otherConversations")} (${ctx.otherTabs.length})`;
}

export function glyph(doc: Document, kind: "loading" | "site"): HTMLElement {
  const fav = doc.createElement("span");
  fav.className = "fav";
  fav.setAttribute("data-glyph", kind);
  fav.innerHTML = kind === "loading" ? ICONS.spin : ICONS.globe;
  return fav;
}

/**
 * The tab's icon slot, never an empty square: the site's icon (the daemon's data URL), else a
 * small spinner while the tab loads, else a neutral globe. Every state is the same 14 px box.
 */
export function favOf(ctx: PanelContext, tab: ViewerTab | undefined): HTMLElement {
  if (tab !== undefined && isIconDataUrl(tab.favicon)) {
    const img = ctx.doc.createElement("img");
    img.className = "fav";
    img.alt = "";
    img.src = tab.favicon;
    // An icon the browser cannot draw falls back to the globe.
    img.addEventListener("error", () => img.replaceWith(glyph(ctx.doc, "site")), { once: true });
    return img;
  }
  return glyph(ctx.doc, tab?.loading === true ? "loading" : "site");
}

/**
 * A tab of the tree chosen in the strip or the tabs menu. In control it is a `switch` (for a
 * tab of this conversation it also becomes its active tab); while watching it changes only this
 * viewer's shown tab (`show`, allowed in the watch state). The daemon's next state marks it.
 */
export function pickTab(ctx: PanelContext, tab: ViewerTab): void {
  if (ctx.interactive()) ctx.send({ t: "tab", action: "switch", tabId: tab.id });
  else if (!tab.active) ctx.send({ t: "show", tabId: tab.id });
}

/** The other conversations' tabs as menu entries, each moved here on a click (an adopt). */
export function otherItems(ctx: PanelContext): MenuItem[] {
  return ctx.otherTabs.map((tab) => ({
    label: tabName(ctx, tab),
    hint: ctx.text("moveHere"),
    // Another conversation's tab carries no icon (by design): the neutral globe.
    fav: () => glyph(ctx.doc, "site"),
    run: () => ctx.send({ t: "tab", action: "adopt", tabId: tab.id }),
  }));
}

export function buildTabsMenuItems(ctx: PanelContext): MenuItem[] {
  const items: MenuItem[] = [];
  const subs = subGroups(ctx.tabs);
  let group = "own";
  for (const tab of ctx.tabs) {
    if (tab.group !== group) {
      group = tab.group;
      if (group !== "own") items.push({ label: groupLabel(ctx, group, subs), heading: true });
    }
    items.push({
      label: tabName(ctx, tab),
      current: tab.active,
      fav: () => favOf(ctx, tab),
      run: () => pickTab(ctx, tab),
    });
  }
  if (ctx.interactive()) {
    items.push({ label: ctx.text("newTab"), run: () => ctx.send({ t: "tab", action: "open" }) });
  }
  if (ctx.otherTabs.length > 0) {
    items.push({ label: othersLabel(ctx), heading: true }, ...otherItems(ctx));
  }
  return items;
}

function createMenuEntry(ctx: PanelContext, item: MenuItem): HTMLElement {
  if (item.heading === true || item.run === undefined) {
    const h = ctx.doc.createElement("p");
    h.className = "heading";
    h.setAttribute("role", "presentation");
    h.textContent = item.label;
    return h;
  }
  const run = item.run;
  const b = ctx.doc.createElement("button");
  b.type = "button";
  b.setAttribute("role", "menuitem");
  if (item.fav !== undefined) b.appendChild(item.fav());
  const name = ctx.doc.createElement("span");
  name.className = "name";
  name.textContent = item.label;
  b.appendChild(name);
  if (item.hint !== undefined) {
    const hint = ctx.doc.createElement("span");
    hint.className = "hint";
    hint.textContent = item.hint;
    b.appendChild(hint);
  }
  if (item.current) b.setAttribute("aria-current", "true");
  b.addEventListener("click", () => {
    closeMenu(ctx);
    run();
  });
  return b;
}

export function openMenu(ctx: PanelContext, anchor: HTMLElement, items: MenuItem[]): void {
  closeMenu(ctx);
  const menu = ctx.$("menu");
  menu.textContent = "";
  for (const item of items) {
    menu.appendChild(createMenuEntry(ctx, item));
  }
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.round(r.bottom + 4)}px`;
  // Right-aligned with its anchor, moved right only as far as its width needs to stay inside
  // the panel (a narrow panel's anchor, or the centred button of the empty state).
  menu.style.maxWidth = `${Math.max(0, ctx.win.innerWidth - 24)}px`;
  menu.style.right = "12px";
  menu.hidden = false;
  const width = menu.getBoundingClientRect().width;
  const right = Math.max(12, Math.round(ctx.win.innerWidth - r.right));
  menu.style.right = `${Math.max(12, Math.min(right, Math.round(ctx.win.innerWidth - 12 - width)))}px`;
  anchor.setAttribute("aria-expanded", "true");
  (menu.querySelector("button") as HTMLElement | null)?.focus();
}

export function closeMenu(ctx: PanelContext, restoreFocus = false): void {
  ctx.$("menu").hidden = true;
  for (const id of ["tabsbtn", "more", "others", "empty-others"]) {
    const trigger = ctx.$(id);
    if (!trigger.hasAttribute("aria-expanded")) continue;
    trigger.removeAttribute("aria-expanded");
    if (restoreFocus) trigger.focus();
  }
}

export function openOthers(ctx: PanelContext, anchor: HTMLElement): void {
  openMenu(ctx, anchor, [{ label: othersLabel(ctx), heading: true }, ...otherItems(ctx)]);
}

function createTabElement(ctx: PanelContext, tab: ViewerTab, watchOnly: boolean): HTMLElement {
  const el = ctx.doc.createElement("div");
  el.className = "tab";
  el.setAttribute("role", "tab");
  el.setAttribute("data-active", String(tab.active));
  el.setAttribute("data-group", tab.group);
  el.setAttribute("aria-selected", String(tab.active));
  el.appendChild(favOf(ctx, tab));
  const label = ctx.doc.createElement("button");
  label.type = "button";
  label.className = "label";
  const name = tabName(ctx, tab);
  label.textContent = name;
  label.title = name;
  // Like browser tabs: a click shows the tab, also while only watching.
  label.addEventListener("click", () => pickTab(ctx, tab));
  el.appendChild(label);
  // Close only while the person is in control (the design's take over state).
  if (!watchOnly && tab.active && ctx.control === "user") {
    const close = ctx.doc.createElement("button");
    close.type = "button";
    close.className = "x";
    close.innerHTML = ICONS.close;
    close.setAttribute("aria-label", ctx.text("closeTab"));
    close.addEventListener("click", () => ctx.send({ t: "tab", action: "close", tabId: tab.id }));
    el.appendChild(close);
  }
  return el;
}

export function renderTabs(ctx: PanelContext): void {
  const box = ctx.$("tablist");
  box.textContent = "";
  const watchOnly = !ctx.interactive();
  const subs = subGroups(ctx.tabs);
  let group = "own";
  for (const tab of ctx.tabs) {
    if (tab.group !== group) {
      group = tab.group;
      if (group !== "own") {
        const label = ctx.doc.createElement("span");
        label.className = "group";
        label.setAttribute("role", "presentation");
        label.textContent = groupLabel(ctx, group, subs);
        box.appendChild(label);
      }
    }
    box.appendChild(createTabElement(ctx, tab, watchOnly));
  }
  if (!watchOnly) {
    const add = ctx.doc.createElement("button");
    add.type = "button";
    add.className = "add";
    add.innerHTML = ICONS.plus;
    add.setAttribute("aria-label", ctx.text("newTab"));
    add.addEventListener("click", () => ctx.send({ t: "tab", action: "open" }));
    box.appendChild(add);
  }
  const others = ctx.$("others");
  others.hidden = ctx.otherTabs.length === 0;
  others.textContent = othersLabel(ctx);
  // Narrow panels: one button for the tabs and the address.
  const active = ctx.tabs.find((x) => x.active);
  ctx.$("tabsbtn").querySelector(".fav")?.replaceWith(favOf(ctx, active));
  ctx.$("tabsbtn-name").textContent =
    active === undefined ? "" : hostOf(active.url) || tabName(ctx, active);
  ctx.$("tabsbtn-count").textContent = String(ctx.tabs.length);
  ctx.$("tabsbtn").setAttribute("aria-label", `${ctx.text("tabs")}: ${ctx.tabs.length}`);
}

/** The address as host (ink) and the rest (muted) while the field is not being edited. */
export function renderUrl(ctx: PanelContext, u: string): void {
  let host = u;
  let rest = "";
  try {
    const p = new URL(u);
    if (p.protocol === "http:" || p.protocol === "https:") {
      host = p.host;
      rest = `${p.pathname === "/" ? "" : p.pathname}${p.search}${p.hash}`;
    }
  } catch {
    // Not a URL (about:blank and the like): shown as it is.
  }
  ctx.$("urltext-host").textContent = host;
  ctx.$("urltext-path").textContent = rest;
}
