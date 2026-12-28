// Live-view stream protocol: binary screencast frames, cursor keywords, favicon checks, viewer
// input messages, and daemon state/event messages.

import type { ReportedPermission, ViewerViewport, ViewportProfile } from "./constants.js";
import type { PendingDialogView } from "./dialogs.js";

/** The most frames per second a viewer gets (a slow link gets fewer, see viewer-pacing.ts). */
export const VIEWER_MAX_FPS = 15;

/** The most frames a viewer may have unacknowledged before the daemon holds the next one. */
export const VIEWER_UNACKED_FRAMES = 2;

/** The longest `char` text one viewer message carries, in code points (a paste is cut to it). */
export const VIEWER_TEXT_MAX_CHARS = 10_000;

/** The cursor keywords a viewer may show (anything else is `default`). */
// capybara:allow-module-state read-only constant (a keyword list, never written)
export const VIEWER_CURSORS = [
  "default",
  "pointer",
  "text",
  "vertical-text",
  "crosshair",
  "move",
  "grab",
  "grabbing",
  "not-allowed",
  "no-drop",
  "wait",
  "progress",
  "help",
  "context-menu",
  "cell",
  "copy",
  "alias",
  "zoom-in",
  "zoom-out",
  "col-resize",
  "row-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "n-resize",
  "e-resize",
  "s-resize",
  "w-resize",
  "ne-resize",
  "nw-resize",
  "se-resize",
  "sw-resize",
  "all-scroll",
  "none",
] as const;

export type ViewerCursor = (typeof VIEWER_CURSORS)[number];

/** A known cursor keyword, else `default`. */
export function toViewerCursor(value: unknown): ViewerCursor {
  return typeof value === "string" && (VIEWER_CURSORS as readonly string[]).includes(value)
    ? (value as ViewerCursor)
    : "default";
}

/** The first byte of a binary frame message (a JSON message starts with `{`). */
export const FRAME_TAG = 0;

/** Tag, seq (u32), width (u16), height (u16), all big-endian, before the JPEG. */
export const FRAME_HEADER_BYTES = 9;

/** One screencast frame as the viewer receives it. */
export interface ViewerFrame {
  seq: number;
  width: number;
  height: number;
  jpeg: Uint8Array;
}

/** A frame as one binary viewer message. */
export function encodeFrame(f: ViewerFrame): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_BYTES + f.jpeg.byteLength);
  const v = new DataView(out.buffer);
  v.setUint8(0, FRAME_TAG);
  v.setUint32(1, f.seq >>> 0);
  v.setUint16(5, f.width);
  v.setUint16(7, f.height);
  out.set(f.jpeg, FRAME_HEADER_BYTES);
  return out;
}

/** The frame in a viewer message, or null when it is not a frame (a JSON message). */
export function decodeFrame(m: Uint8Array): ViewerFrame | null {
  if (m.byteLength < FRAME_HEADER_BYTES || m[0] !== FRAME_TAG) return null;
  const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
  return {
    seq: v.getUint32(1),
    width: v.getUint16(5),
    height: v.getUint16(7),
    jpeg: m.subarray(FRAME_HEADER_BYTES),
  };
}

/**
 * The default cap, in bytes, of one viewer message (a frame's header and JPEG). A frame
 * above the cap is sent smaller or not at all. The daemon's environment variable
 * BROWSER_FRAME_MAX_BYTES overrides it (a provider whose stream frames are smaller sets it lower).
 */
export const DEFAULT_FRAME_MAX_BYTES = 256 * 1024;

/** Input directed at the page shown in a specific frame. */
export type ViewerPageInput =
  | {
      t: "mouse";
      kind: "move" | "down" | "up" | "wheel";
      x: number;
      y: number;
      button?: "left" | "right";
      dx?: number;
      dy?: number;
    }
  | { t: "key"; kind: "down" | "up" | "char"; key: string; code?: string; text?: string }
  /**
   * Touch input in viewport coordinates (control only): dispatched as touch events in the `phone`
   * profile; in `desktop` a tap is a click and a one-finger pan scrolls.
   */
  | {
      t: "touch";
      kind: "start" | "move" | "end" | "cancel";
      points: { id: number; x: number; y: number }[];
    };

export type ViewerIn =
  | { t: "hello"; maxWidth: number; maxHeight: number }
  | { t: "resize"; maxWidth: number; maxHeight: number }
  | (ViewerPageInput & { frameSeq: number; controlEpoch: number })
  | { t: "nav"; url?: string; action?: "back" | "forward" | "reload" }
  /**
   * Tab actions on the viewer's tree. `open` (control only): a new tab owned by the viewer's
   * conversation, made its active tab and shown. `switch` (control only): shows a tab of the
   * tree; for a tab of the viewer's own conversation it also becomes that conversation's active
   * tab. `close` (control only): closes a tab of the tree. `adopt` (also in the watch state):
   * moves a tab of another tree (or an unowned one) to the viewer's conversation, as the tool's
   * adopt does; a tab of the viewer's own tree is ignored; refused while its owner is in use, which
   * answers `{ t: "notice", code: "tab_in_use" }`, or at the conversation's cap (`tab_cap`).
   */
  | { t: "tab"; action: "open" | "switch" | "close" | "adopt"; tabId?: string }
  /**
   * Chooses the viewer's shown tab among its tree's tabs (also in the watch state: it moves no
   * ownership and no agent's active tab). Any other tab id is ignored.
   */
  | { t: "show"; tabId: string }
  | { t: "takeover" }
  | { t: "handback" }
  | { t: "frame-ack"; seq: number }
  /** The answer to a `ping`, sent at once. */
  | { t: "pong"; id: number }
  /**
   * Answers the pending dialog `id` of a tab of the viewer's tree (control only; a stale id changes
   * nothing). `text` for a prompt; `username` / `password` for an auth dialog's accept: kept in
   * the daemon's memory only and sent only to the dialog's origin, never echoed anywhere.
   */
  | {
      t: "dialog";
      id: string;
      action: "accept" | "dismiss";
      text?: string;
      username?: string;
      password?: string;
    }
  /**
   * Allows a permission the page asked for (control only): only a grantable permission and only
   * for an origin–permission pair the daemon recorded on a tab of the viewer's tree. Lasts for the
   * daemon's life.
   */
  | { t: "permission"; origin: string; permission: string; allow: true }
  /** Switches the viewport profile (control only); hand back restores `desktop`. */
  | { t: "viewport"; profile: ViewportProfile };

/** The largest tab icon sent to the panel (raw bytes; a larger one keeps the placeholder). */
export const FAVICON_MAX_BYTES = 8 * 1024;

/** Whether a value is a tab icon the daemon would send (the panel shows only these). */
export const isIconDataUrl = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 64 + Math.ceil((FAVICON_MAX_BYTES * 4) / 3) &&
  /^data:image\/(png|x-icon|gif|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(s);

export interface ViewerTab {
  id: string;
  title: string;
  url: string;
  /** Whether this is the viewer's shown tab (the one its frames and input are on). */
  active: boolean;
  /**
   * The tab's group in the viewer's tree: `"own"` for the viewer's own conversation, else an
   * opaque key per other conversation of the tree (`"sub1"`, `"sub2"`, …, stable for the
   * viewer's lifetime; no conversation names). `state.tabs` lists the `own` group first, then each
   * other group in order of first appearance.
   */
  group: string;
  /**
   * Set while the tab shows a verification page (a bot check or CAPTCHA): the panel offers the
   * person to complete it; cleared once the tab's page changes. A stable field: the panel builds on
   * `kind` and `url`.
   */
  blocker?: { kind: "verification"; url: string };
  /** Granted local port the device proxy could not connect to for the shown document. */
  unreachableLocalPort?: number;
  /**
   * The site's icon as a `data:image/(png|x-icon|gif|jpeg|webp|svg+xml);base64,…` URL (at most
   * FAVICON_MAX_BYTES of image), fetched by the browser through the device's network rules;
   * absent until known or when the site has none (the panel shows a globe glyph).
   */
  favicon?: string;
  /** Set while the tab loads a document: the panel's icon slot shows a small spinner. */
  loading?: true;
}

/** A tab of another conversation tree as a viewer sees it: no per-tab detail beyond this. */
export interface ViewerOtherTab {
  id: string;
  title: string;
  url: string;
}

/** A pending handoff of the viewer's tree. */
export interface ViewerHandoff {
  callId: string;
  /**
   * The conversation that asked (from the trusted request): an opaque id the panel only echoes in
   * its handoff answer, never shows.
   */
  conversationId: string;
  /** At most HANDOFF_MAX_CHARS. */
  message: string;
  /** The tabs that conversation owns. */
  tabIds: string[];
}

/** The JSON viewer messages (frames are binary, {@link encodeFrame}). */
export type ViewerOut =
  | {
      t: "state";
      /** The tabs of the viewer's tree, grouped (see {@link ViewerTab.group}). */
      tabs: ViewerTab[];
      /** The viewer's shown tab; absent when the tree owns no tab (the panel's empty state). */
      shown?: string;
      /** Tabs of other conversation trees and unowned tabs, in tab order. */
      otherTabs: ViewerOtherTab[];
      /** Whether the shown tab is loading a document. */
      loading: boolean;
      /** Whether the shown tab's page is https. */
      secure: boolean;
      control: "agent" | "user";
      controlEpoch: number;
      /**
       * The agent's latest click on the shown tab; `seq` grows with every click on any tab, so a
       * viewer flashes only new ones.
       */
      lastClick?: { x: number; y: number; seq: number };
      /** The tree's pending handoffs, oldest first (the newest is last). */
      handoffs: ViewerHandoff[];
      /**
       * The newest pending watch of the viewer's tree (a parked long wait): what the agent waits
       * for (`label`, at most 200 characters) and until when (ISO).
       */
      waiting?: { label: string; until: string };
      /** The pending dialogs of the tree's tabs (at most one per tab). */
      dialogs: PendingDialogView[];
      /** The viewport the page has now (input and the picture's aspect follow it). */
      viewport: ViewerViewport;
      locationEmulated?: boolean;
      restoredViewport?: boolean;
    }
  /**
   * A host the device refused for a page of the viewer's tree. `url`: the page to open once the
   * host is allowed (the blocked navigation, or the page whose resource was refused). With
   * `kind: "loopback"`, a local port (`port`) the tree does not hold: the panel offers to open it
   * for the conversation.
   */
  | {
      t: "blocked";
      host: string;
      url: string;
      port?: number;
      kind?: "loopback";
      /** For a loopback port a page's subresource requested: that page's host. */
      origin?: string;
    }
  /** The tree's loopback grant list changed; the panel re-reads it from the kernel. */
  | { t: "loopback-ports-changed" }
  /**
   * An informational dialog on a page of the viewer's tree: an alert (already closed) or a file
   * chooser. Decision dialogs are in `state.dialogs`.
   */
  | { t: "dialog"; kind: "alert" | "file"; message: string }
  /** A page of the viewer's tree asked for a permission, which was denied. */
  | { t: "permission"; origin: string; permission: ReportedPermission; grantable: boolean }
  /** Answered at once with `pong`: the round trip of a tiny message paces the frames. */
  | { t: "ping"; id: number }
  /** The page's cursor at the pointer, sent after a move when it changed (takeover only). */
  | { t: "cursor"; cursor: ViewerCursor }
  /**
   * A viewer `adopt` was refused: `tab_in_use`, the tab's owner is using it right now; `tab_cap`,
   * the viewer's conversation already owns MAX_TABS_PER_CONVERSATION tabs.
   */
  | { t: "notice"; code: "tab_in_use" | "tab_cap" }
  /** Dispatched means submitted to the browser, even if its completion cannot be observed. */
  | {
      t: "input-result";
      input: ViewerPageInput["t"];
      kind: ViewerPageInput["kind"];
      status: "dispatched" | "dropped";
    };
