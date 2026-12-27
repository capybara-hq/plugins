// Shared constants, geometry helpers, types, and runtime state for the browser panel.
import type {
  SiteAccessAction,
  SiteAccessGrant,
  ViewerHandoff,
  ViewerIn,
  ViewerOtherTab,
  ViewerOut,
  ViewerTab,
  ViewerViewport,
} from "../../daemon/protocol.js";
import { VIEWPORT } from "../../daemon/protocol.js";
import { type Locale, type StringKey, t } from "./i18n.js";
import { withSystemFaces } from "./page.js";

export const SITE_GRANT_LABELS = {
  evaluate: "siteGrantScript",
  "storage-read": "siteGrantRead",
  "storage-clear": "siteGrantClear",
  "permission-grant": "siteGrantClipboard",
} as const satisfies Record<SiteAccessAction, StringKey>;

export type SiteApproval = Required<SiteAccessGrant>;

export const PROTOCOL = "capybara-embed/1";
export const ASPECT = VIEWPORT.width / VIEWPORT.height;
/** The side view's frame budget; the expanded view (a takeover) may ask for the full viewport. */
export const SIDE_MAX_WIDTH = 640;
/**
 * Frames are sized to the picture's CSS box times the device pixel ratio, capped here: a Retina
 * screen at 2x would ask four times the bytes of 1x for text that reads well at 1.25x.
 */
export const MAX_DPR = 1.25;
/** The ground around the picture (CSS `#stage` padding). */
export const STAGE_PAD = 12;
export const HIDDEN_CLOSE_MS = 60_000;
export const COMPACT_BELOW = 600;
/**
 * Backoff of the retries of a 4404 that follows a live view (the service restarting, e.g. after an
 * allow) before "not running". A 4404 before any live view is "not running" at once.
 */
export const RESTART_RETRY_MS = [1000, 3000] as const;
/** The "not running" state looks for the browser this often while visible, for this long. */
export const EMPTY_POLL_MS = 10_000;
export const EMPTY_POLL_FOR_MS = 30 * 60_000;
/** How long a dialog or notice strip stays up. */
export const STRIP_MS = 10_000;
/** How long an allowed page is opened again on a new connection (a restarted daemon). */
export const PENDING_NAV_MS = 30_000;
/**
 * Well-known database ports, named on the loopback strip (the SDK's `LOOPBACK_DATABASE_PORTS`;
 * the panel bundle does not load the SDK, a test keeps the two equal).
 */
export const DATABASE_PORTS: readonly number[] = [5432, 3306, 6379, 27017];
/**
 * Clicks on the loopback strip's action are ignored this long after the strip appears or its
 * port changes: a page can raise the strip at any moment, timed under the person's pointer.
 */
export const LOOPBACK_CLICK_GUARD_MS = 500;
/** How long an unanswered loopback strip stays up. */
export const LOOPBACK_STRIP_MS = 60_000;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The largest rectangle of the page's aspect (16:10 by default) centred in a panel. */
export function letterbox(width: number, height: number, aspect = ASPECT): Rect {
  let w = width;
  let h = Math.round(w / aspect);
  if (h > height) {
    h = height;
    w = Math.round(h * aspect);
  }
  return { x: Math.round((width - w) / 2), y: Math.round((height - h) / 2), w, h };
}

/**
 * Maps a point inside the drawn picture (rect-relative CSS pixels) to coordinates of the page's
 * viewport (the desktop one unless the person chose the phone profile).
 */
export function mapPoint(
  px: number,
  py: number,
  rect: Rect,
  vp: { width: number; height: number } = VIEWPORT,
): { x: number; y: number } {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  return {
    x: Math.round(clamp(px / rect.w, 1) * vp.width),
    y: Math.round(clamp(py / rect.h, 1) * vp.height),
  };
}

export interface Socket {
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: Uint8Array): void;
  close(): void;
}

export interface PanelOptions {
  window: Window & typeof globalThis;
  fetch?: typeof fetch;
  WebSocket?: new (url: string, protocols: string[]) => Socket;
  /** Sends a message to the host page (the embed bridge). */
  post?: (msg: unknown) => void;
  /** Decodes a JPEG into something drawable. */
  decode?: (jpeg: Uint8Array) => Promise<CanvasImageSource>;
}

/** A menu entry: a button (`run`), or a heading that groups the buttons after it. */
export interface MenuItem {
  label: string;
  /** A short action word after the label (the other conversations' "Move here"). */
  hint?: string;
  current?: boolean;
  heading?: boolean;
  /** The entry's icon slot (a tab's icon or glyph); none for actions. */
  fav?(): HTMLElement;
  run?(): void;
}

export interface Observer {
  observe(el: Element): void;
}

export type View = "connecting" | "live" | "empty" | "offline" | "error";
export type Layer = "idle" | "skeleton" | "app";
export type StateMessage = Extract<ViewerOut, { t: "state" }>;

export interface PortGrant {
  port: number;
  database: boolean;
}

export interface LoopbackRefusal {
  port: number;
  url: string;
  origin?: string;
  shownAt: number;
}

export interface PermissionPrompt {
  origin: string;
  permission: string;
  grantable: boolean;
}

export interface PendingNav {
  url: string;
  sentOn: Socket | null;
  until: number;
}

export function normalizeUrl(raw: string): string {
  const v = raw.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
}

export function hostOf(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
}

/** The kernel's refusal message from an error body, if any. */
export async function refusalOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: unknown } };
  const m = body.error?.message;
  return typeof m === "string" ? m.slice(0, 300) : "";
}

function isFontToken(name: string): boolean {
  return name === "--cb-font" || name === "--cb-font-prose" || name === "--cb-font-code";
}

export function applyTheme(doc: Document, tokens: unknown, theme: unknown): void {
  const root = doc.documentElement;
  if (theme === "dark" || theme === "light") root.setAttribute("data-theme", theme);
  if (tokens === null || typeof tokens !== "object") return;
  for (const [name, value] of Object.entries(tokens)) {
    if (name.startsWith("--cb-") && typeof value === "string" && value.length <= 200) {
      // The host's web fonts do not reach this frame: its stacks get the system faces.
      root.style.setProperty(name, isFontToken(name) ? withSystemFaces(value) : value);
    }
  }
}

/** Shared DOM handles, environment hooks, and mutable runtime state for a mounted panel. */
export class PanelContext {
  readonly win: Window & typeof globalThis;
  readonly doc: Document;
  readonly doFetch: typeof fetch;
  readonly SocketCtor: new (
    url: string,
    protocols: string[],
  ) => Socket;
  readonly post: (msg: unknown) => void;
  readonly decode: (jpeg: Uint8Array) => Promise<CanvasImageSource>;
  readonly view: HTMLCanvasElement;
  readonly stage: HTMLElement;
  readonly url: HTMLInputElement;

  locale: Locale = "en";
  token = "";
  viewerProof = "";
  started = false;
  sock: Socket | null = null;
  mode: View = "connecting";
  tabs: ViewerTab[] = [];
  otherTabs: ViewerOtherTab[] = [];
  control: "agent" | "user" = "agent";
  lastState: StateMessage | null = null;
  /**
   * The host shows this panel full: the frame fills the box, no resize. Only the host's
   * `panel-mode` sets it (after `init` and on every change, whoever made it: this panel's ask on
   * take over, the host's close control or Esc, the host refusing full mode on a phone).
   */
  full = false;
  /** The page an allow opens, sent again on the first state of a new connection. */
  pendingNav: PendingNav | null = null;
  /** The newest agent click this panel has seen (flash only newer ones). */
  seenClick: number | undefined;
  blockedHost = "";
  blockedUrl = "";
  /** The newest local port refused to the tree (the loopback strip's) and the page to reopen. */
  loopback: LoopbackRefusal | null = null;
  /** The conversation's open local ports (its root's loopback grants), as last read. */
  grants: PortGrant[] = [];
  siteGrants: SiteApproval[] = [];
  /** The newest pending handoff of the tree (the banner's; its answer echoes its conversation). */
  pendingHandoff: ViewerHandoff | null = null;
  image: CanvasImageSource | null = null;
  displayedFrame: number | undefined;
  /** The layer the panel shows now (see `renderLoading`). */
  layer: Layer = "skeleton";
  /** The idle layer shows the tree's empty state (also while a reconnect from it runs). */
  treeIdle = false;
  /** The page's viewport (the daemon's `state.viewport`): input and the picture follow it. */
  viewport: ViewerViewport = { width: VIEWPORT.width, height: VIEWPORT.height, mobile: false };
  /** The newest permission request of the tree (the strip's). */
  permission: PermissionPrompt | null = null;
  /** The phone width was suggested in this takeover already (once per takeover). */
  phoneHinted = false;

  constructor(opts: PanelOptions) {
    this.win = opts.window;
    this.doc = this.win.document;
    this.doFetch = opts.fetch ?? this.win.fetch.bind(this.win);
    this.SocketCtor =
      opts.WebSocket ??
      (this.win.WebSocket as unknown as new (
        url: string,
        protocols: string[],
      ) => Socket);
    this.post = opts.post ?? ((m: unknown) => this.win.parent.postMessage(m, "*"));
    this.decode =
      opts.decode ??
      ((jpeg: Uint8Array) =>
        this.win.createImageBitmap(new Blob([jpeg as BlobPart], { type: "image/jpeg" })));
    this.view = this.$<HTMLCanvasElement>("view");
    this.stage = this.$("stage");
    this.url = this.$<HTMLInputElement>("url");
  }

  $<T extends HTMLElement = HTMLElement>(id: string): T {
    return this.doc.getElementById(id) as T;
  }

  text(key: StringKey): string {
    return t(this.locale, key);
  }

  /**
   * A phone (the host's compact size class, a pushed page): the device's screen, never the
   * panel's width. It takes over inside its drawer (no full mode) with the takeover bar.
   */
  compact(): boolean {
    const sw = this.win.screen?.width ?? 0;
    return sw > 0 && sw < COMPACT_BELOW;
  }

  /** A touch screen (the takeover bar and its 44 px targets show there too). */
  coarse(): boolean {
    return this.win.matchMedia?.("(pointer: coarse)").matches === true;
  }

  /** The person drives the page from this panel: any panel while they hold control. */
  interactive(): boolean {
    return this.control === "user";
  }

  aspect(): number {
    return this.viewport.width / this.viewport.height;
  }

  /** The browser runs but this conversation's tree owns no tab: the tree's empty state. */
  treeEmpty(): boolean {
    return this.mode === "live" && this.lastState !== null && this.tabs.length === 0;
  }

  send(msg: ViewerIn): void {
    if (this.sock === null) return;
    this.sock.send(new TextEncoder().encode(JSON.stringify(msg)));
  }

  /** Asks the host to enter or leave full mode; the host's own `panel-mode` says what it did. */
  askMode(next: boolean): void {
    this.post({ protocol: PROTOCOL, type: "panel-mode", full: next });
  }
}
