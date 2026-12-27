// Shared types, constants, errors and pure helpers for the browser daemon session.

import type { Dialog } from "playwright-core";
import {
  type BlockedHost,
  clipCodePoints,
  DEVTOOLS_OPS,
  DIALOG_QUOTE_CHARS,
  MAX_TABS,
  MAX_TABS_PER_CONVERSATION,
  type PendingDialogView,
  type ReportedPermission,
  type ToolErrorCode,
  type ToolOp,
} from "../protocol.js";
import type { TabBlocker } from "../verification.js";

/**
 * Something the viewers follow. `active`: a conversation's active tab changed. `blocked` and
 * `dialog` carry the root of the page owner's tree (events of unowned pages are not sent); a
 * `blocked` of `kind: "loopback"` is a local port (`port`) the tree does not hold.
 */
export type SessionEvent =
  | { type: "state" }
  | { type: "active"; conversationId: string }
  | { type: "loopback-ports-changed"; root: string }
  | {
      type: "blocked";
      host: string;
      url: string;
      root: string;
      port?: number;
      kind?: "loopback";
      /** The host of the page whose subresource requested the local port. */
      origin?: string;
    }
  | {
      type: "dialog";
      kind: "alert" | "file";
      message: string;
      root: string;
    }
  | {
      type: "permission";
      origin: string;
      permission: ReportedPermission;
      grantable: boolean;
      root: string;
    };

/** A failure with the code the tool reply carries. */
export class ActionError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** What happened in the browser while one request ran. */
export interface Collector {
  /** The request's conversation: only events of its pages land here. */
  conv: string;
  /** The hosts refused for this request's pages, by `host:port` (the proxy's or the loopback check's). */
  blocked: Map<string, BlockedHost>;
  /** Local ports refused to subresources of pages not on the device (`host:port` → page host). */
  probes: Map<string, string>;
  notes: string[];
  pending: Promise<unknown>[];
  /** Downloads that began during the request: waited for, at most `downloadWaitMs`. */
  downloads: { name: string; done: Promise<void>; finished: boolean }[];
}

/** A collector's refused hosts as a reply carries them. */
export function blockedHostsOf(c: Collector): BlockedHost[] {
  return [...c.blocked.values()];
}

/** How long a reply waits for the downloads its action started. */
export const DOWNLOAD_WAIT_MS = 10_000;
/** The default cap on the bytes of downloads in progress (BROWSER_DOWNLOAD_MAX_BYTES). */
export const DEFAULT_DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024;
export const ACTION_TIMEOUT_MS = 10_000;
export const NAVIGATION_TIMEOUT_MS = 30_000;
export const LOAD_GRACE_MS = 5_000;
/**
 * The longest a reply waits on a query of a page besides the action (its title, the verification
 * check): a page whose navigation hangs keeps such queries waiting.
 */
export const PAGE_QUERY_MS = 1_000;
export const MAX_WAIT_MS = 60_000;
/**
 * The largest screenshot, decoded: its base64 plus the reply's JSON stays below the device service
 * message limit (8 MiB), with 64 KiB left for the rest of the reply.
 */
export const MAX_SCREENSHOT_BYTES = Math.floor(((8 * 1024 * 1024 - 64 * 1024) * 3) / 4);
/** Caps of page-controlled text in replies and viewer messages (a title can be megabytes). */
export const MAX_TITLE_CHARS = 2048;
export const MAX_URL_CHARS = 2048;
export const MAX_DIALOG_CHARS = 4096;
export const DEFAULT_WAIT_MS = 10_000;
export const MAX_UNREPORTED = 20;

/** How long a conversation's request waits for its restored tabs to load. */
export const RESTORE_NAV_WAIT_MS = 10_000;

/**
 * How recently a tab must have closed on its own to count as one a crash took: Chromium's tabs
 * close moments before its context reports the close.
 */
export const LOST_TAB_WINDOW_MS = 5_000;

/** An owned tab that closed without the session closing it ({@link BrowserSession.lostTabs}). */
export interface LostTab {
  url: string;
  owner: string;
  root: string;
  /** It was its owner's active tab. */
  active: boolean;
  /** When it closed (the session's clock). */
  at: number;
}

export const TAKEN_OVER_MESSAGE = "The user is controlling the browser; call wait or handoff.";

export const REF_RE = /^(f\d+)?e\d+$/;

/** A wait for a page event in a conversation that has no tab (wait never opens one). */
export const NO_TAB_TO_WAIT_ON =
  "This conversation has no browser tab to wait on; call browser_navigate to open a page first.";

/** A tab's owner: the conversation that acts on it and the root of its tree. */
export interface TabOwner {
  owner: string;
  root: string;
}

/**
 * What the session asks about conversations (DaemonState answers it): whether one is in use, a
 * viewer pins it, how long it has been idle, and the tab parks.
 */
export interface TabUsage {
  /** A request in flight or a conversation park. */
  busy(conversationId: string): boolean;
  pinned(conversationId: string): boolean;
  idleFor(conversationId: string): number;
  lastActiveAt(conversationId: string): number;
  tabParked(tabId: string): boolean;
  tabClosed(tabId: string): void;
  /** The conversation gained a tab (adopt, a person's tab, a restore). */
  seen(conversationId: string, root: string): void;
  /** Whether the daemon keeps state for the conversation (it has not idle closed). */
  known(conversationId: string): boolean;
  /** Starts a park (a held dialog pins its tab: dialogs spec §3, R2). */
  park(
    conversationId: string,
    root: string,
    spec: { kind: string; key: string; tabId: string },
  ): void;
  /** Ends a park; an unknown one changes nothing. */
  unpark(conversationId: string, kind: string, key: string): void;
}

/** Usage for a session without a daemon state: nobody busy, everybody idle for good. */
export const NO_USAGE: TabUsage = {
  busy: () => false,
  pinned: () => false,
  idleFor: () => Number.POSITIVE_INFINITY,
  lastActiveAt: () => Number.NEGATIVE_INFINITY,
  tabParked: () => false,
  tabClosed: () => undefined,
  seen: () => undefined,
  known: () => true,
  park: () => undefined,
  unpark: () => undefined,
};

/** The park kind of a held decision dialog (key: the dialog id; it pins the dialog's tab). */
export const DIALOG_PARK = "dialog";

/** A dialog held until answered: its view, the Playwright dialog (none for auth), its owner. */
export interface HeldDialog {
  view: PendingDialogView;
  dialog: Dialog | undefined;
  owner: TabOwner;
  /** For `auth`: the document the 401 answered (a later navigation away clears the dialog). */
  atUrl?: string;
}

/** Whether a held dialog blocks its page (JS dialogs are modal; an auth dialog is not). */
export const blocks = (h: HeldDialog | undefined): h is HeldDialog =>
  h !== undefined && h.view.kind !== "auth";

/** A held dialog's order (its id's number grows). */
export const seqOf = (h: HeldDialog) => Number(h.view.id.slice(1));

/**
 * The operations a JS dialog blocks on its tab (they fail fast with `dialog_open`). A screenshot
 * too: a modal dialog stops the page's renderer, so even a capture never answers.
 */
// capybara:allow-module-state read-only constant (device service process, not the kernel)
export const BLOCKED_OPS = new Set<ToolOp["op"]>([
  ...DEVTOOLS_OPS,
  "screenshot",
  "navigate",
  "click",
  "hover",
  "type",
  "select",
  "press",
  "scroll",
  "upload",
  "click_at",
  "type_at",
]);

/**
 * The refusal while another conversation's page holds a dialog in a browser that runs as one
 * process (the headless shell on macOS): the dialog stops every page until it is answered.
 */
export const PAUSED_BY_DIALOG_MESSAGE =
  "A dialog on another conversation's page pauses the whole browser on this device (it runs as one process) until the user or that conversation answers it; retry later.";

/** The refusal of a dialog answer naming a dialog that is no longer the pending one. */
export const DIALOG_CHANGED_MESSAGE =
  "The dialog changed; call browser_snapshot to see the current one.";
/** The refusal of a dialog answer when the conversation has no pending dialog. */
export const NO_DIALOG_MESSAGE =
  "No dialog is open on this tab; call browser_snapshot to see the page.";

/** The most origin–permission pairs the daemon records (reports beyond are dropped). */
export const MAX_PERMISSION_PAIRS = 50;

/** Titles of other conversations' tabs in a tab list are cut to this (outside text, kept short). */
export const OTHER_TITLE_CHARS = 120;

/** The refusal of a switch or close of another conversation's tab. */
export const notYourTab = (id: string) =>
  `Tab ${id} belongs to another conversation; call browser_tabs with action adopt and tabId ${id} first if the user asked you to use it.`;
/** The refusal of an adopt while the tab's owner is in use. */
export const tabInUse = (id: string) =>
  `Tab ${id} is in use by another conversation right now; retry shortly or open your own tab.`;
/** The note to a conversation whose tab another one adopted. */
export const tabMoved = (id: string, title: string) =>
  `Tab ${id} (${title}) was moved to another conversation.`;
/** The note to a conversation whose tab the device cap closed. */
export const tabEvicted = (id: string, title: string) =>
  `Tab ${id} (${title}) was closed to make room for another conversation.`;
/** The refusal at the per-conversation cap. */
export const CONVERSATION_CAP_MESSAGE = `This conversation has ${MAX_TABS_PER_CONVERSATION} tabs open, the most one conversation keeps; close one first.`;
/** The refusal at the device cap when nothing could be evicted. */
export const deviceCapMessage = (own: number) =>
  own > 0
    ? `The browser has ${MAX_TABS} tabs open, the most it keeps (${own} ${own === 1 ? "is" : "are"} this conversation's); close one of yours first.`
    : `Other conversations hold all ${MAX_TABS} tabs of the browser; retry later or ask the user to close one in the browser panel.`;

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  /** Set while the tab shows a verification page (bot check, CAPTCHA); cleared when it changes. */
  blocker?: TabBlocker;
  /** Granted local port the proxy could not connect to for the current document. */
  unreachableLocalPort?: number;
  /** The tab's site icon as a `data:image/...` URL, once fetched (the panel shows a glyph). */
  favicon?: string;
  /** The tab is loading a document (the panel's icon slot spins). */
  loading?: true;
}

/** `s` cut to `max` characters, with an ellipsis when cut. */
export function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** A URL's host, or "" (about:blank, an unparsable URL). */
export function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}

/** A URL as Chromium writes it (for comparing a request with a goto's address). */
export function hrefOf(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

/** A document address without its fragment (a request's URL has none; a frame's may). */
export function docUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    return u.href;
  } catch {
    return raw;
  }
}

/** The origin of a URL, or undefined (an opaque origin counts as none). */
export function originOf(raw: string): string | undefined {
  try {
    const o = new URL(raw).origin;
    return o === "null" ? undefined : o;
  } catch {
    return undefined;
  }
}

/** `host:port` as a URL writes it (an IPv6 literal bracketed). */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

/** An http(s) URL from what a person or agent typed: a bare host gets https://. */
export function normalizeUrl(raw: string): string {
  const s = raw.trim();
  if (s === "about:blank") return s;
  const withScheme =
    /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/]+:\d+(\/|$)/.test(s) ? s : `https://${s}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new ActionError("failed", `${JSON.stringify(raw)} is not a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ActionError("failed", `Only http and https URLs can be opened, not ${url.protocol}`);
  }
  return url.href;
}

/** A URL without its query and fragment (other conversations' tabs in a list). */
export function bareUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return raw.replace(/[?#].*$/s, "");
  }
}

/**
 * Whether a tab is the unowned blank tab Chromium starts with (or one a conversation left): it is
 * nobody's page, so neither tab lists nor viewers' other-conversation menus show it.
 */
export function isStartBlank(tab: { owner?: string | undefined; url: string }): boolean {
  return tab.owner === undefined && tab.url === "about:blank";
}

/** The operations that act on the conversation's active tab (they get one when it has none). */
export function isActing(req: ToolOp): boolean {
  if (req.op === "handoff_notice" || req.op === "handoff_clear" || req.op === "dialog")
    return false;
  if (req.op === "watch_start" || req.op === "watch_poll" || req.op === "watch_end") return false;
  if (req.op === "tabs") return req.action !== "list" && req.action !== "adopt";
  return true;
}

/** Whether `e` is Playwright's timeout. */
export const isTimeout = (e: unknown): boolean => e instanceof Error && e.name === "TimeoutError";

/** An error {@link isTimeout} takes for Playwright's timeout. */
export function timeoutError(message: string): Error {
  const e = new Error(message);
  e.name = "TimeoutError";
  return e;
}

export const firstLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0]?.replace(/^[a-zA-Z.]+: /, "") ?? "";

/** The scheme and Basic realm of a `WWW-Authenticate` value (realm clipped). */
export function authChallenge(header: string): { scheme: string; realm: string } {
  const scheme = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)/.exec(header)?.[1] ?? "";
  const realm = /realm\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/i.exec(header);
  return {
    scheme,
    realm: clipCodePoints(
      (realm?.[1] ?? realm?.[2] ?? "").replace(/\\(.)/g, "$1"),
      DIALOG_QUOTE_CHARS,
    ),
  };
}
