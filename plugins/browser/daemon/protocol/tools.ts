// Tool request/reply protocol, watch bookkeeping, and error/refusal shapes exchanged between the
// plugin server and the browser daemon.

import type {
  BrowserPermission,
  BrowserViewport,
  GeolocationOverride,
  SiteAccessApproval,
  SiteAccessChallenge,
  SiteAccessGrant,
  ViewportPreset,
} from "./constants.js";
import type { PendingDialogView } from "./dialogs.js";

/**
 * Long waits (browser long waits spec §6.2): the most watches the daemon keeps; a start past it
 * drops the oldest latched watch, else the oldest one.
 */
export const MAX_WATCHES = 16;

/**
 * A watch not polled for this long is dropped (below the daemon's IDLE_STOP_MS): each poll is the
 * watch's heartbeat, so a watch whose run ended or was skipped costs at most this long.
 */
export const WATCH_HEARTBEAT_MS = 10 * 60_000;

/** The longest condition text a watch or wait keeps (a text, a ref or a URL part). */
export const WAIT_CONDITION_MAX_CHARS = 2000;

/**
 * One wait condition: a text appears, an element ref appears, the active tab's URL contains a
 * string, the next navigation finishes, or the next download finishes saving into the workspace.
 */
export type WaitCondition =
  | { text: string }
  | { ref: string }
  | { urlContains: string }
  | { navigation: true }
  | { download: true };

/**
 * A watch's latched state (`watch_start` / `watch_poll` / `watch_end` replies). `met` with `at`
 * (ISO) and, for a download, `detail` (the saved path); `ended` with `reason`: `dialog` (a dialog
 * opened on the watched tab; `detail` its message), `tab_closed`, or `deadline` (its remaining
 * time passed on the device's clock); `unknown`: the daemon has no such watch (never started,
 * dropped without polls, evicted, or the browser restarted).
 */
export interface WatchState {
  state: "pending" | "met" | "ended" | "unknown";
  reason?: "dialog" | "tab_closed" | "deadline";
  at?: string;
  detail?: string;
}

/**
 * What every request carries besides its operation: the tool call's conversation and the root of
 * its conversation tree (equal outside sub-agents). Both non-empty strings, from the kernel's tool
 * call context; the daemon trusts them as it trusts the socket (spec §3).
 */
export interface RequestConversation {
  conversationId: string;
  rootConversationId: string;
  /**
   * The local ports the root's tree holds now (the kernel's live loopback port grants, sent by the
   * plugin server with every request): the whole set, which replaces the daemon's copy for the
   * root; absent clears it. A tab reaches `localhost`, `127.0.0.1` or `[::1]` on a port
   * only while its owner's root holds it.
   */
  loopbackPorts?: number[];
  /** Trusted kernel approval for a single rerun, written by the plugin server. */
  siteAccess?: SiteAccessApproval;
  /** The tree's whole set of live grants, fetched by the plugin server for this request. */
  siteGrants?: SiteAccessGrant[];
}

/**
 * One operation of a request (what the plugin server builds from tool input).
 *
 * Acting operations (navigate, snapshot, screenshot, the element and coordinate actions, wait,
 * `tabs open` / `switch` / `close`) act on the conversation's active tab; a conversation with no
 * live tab first claims an unowned tab, else gets a new one (subject to the caps). Non-acting
 * operations never open a tab: `tabs list`, `tabs adopt`, `handoff_notice`, `handoff_clear` and
 * the watch operations (`watch_start` binds to the active tab, refused without one).
 *
 * `tabs list` lists the conversation's own tabs, then the tree's other tabs, then other trees'
 * tabs (titles clipped to 120 characters, URLs without query or fragment outside its own).
 * `tabs switch` / `close` take only the conversation's own tabs. `tabs adopt` moves `tabId` to the
 * conversation (owner and root) and makes it its active tab; refused while the tab's owner is in
 * use (a request in flight or a pending park).
 */
export type ToolOp =
  | { op: "navigate"; url?: string; action?: "back" | "forward" | "reload" }
  | {
      op: "tabs";
      action: "list" | "open" | "switch" | "close" | "adopt";
      tabId?: string;
      url?: string;
    }
  | { op: "snapshot" }
  | {
      op: "permissions";
      action: "list" | "grant" | "revoke";
      origin?: string;
      permissions?: BrowserPermission[];
      geolocation?: (Omit<GeolocationOverride, "accuracy"> & { accuracy?: number }) | null;
    }
  | {
      op: "viewport";
      preset?: ViewportPreset;
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
    }
  | { op: "evaluate"; expression: string; ref?: string; timeoutMs?: number }
  | {
      op: "storage";
      action: "list" | "clear";
      kinds?: ("cookies" | "localStorage" | "sessionStorage")[];
      origin?: string;
      name?: string;
    }
  | {
      op: "console";
      sinceSeq?: number;
      limit?: number;
      level?: "all" | "error" | "warning";
      textContains?: string;
    }
  | {
      op: "network";
      sinceSeq?: number;
      limit?: number;
      urlContains?: string;
      resourceTypes?: string[];
      failedOnly?: boolean;
    }
  | {
      op: "pdf";
      name?: string;
      format?: "A4" | "Letter";
      landscape?: boolean;
      printBackground?: boolean;
      pageRanges?: string;
    }
  | { op: "drag"; fromRef: string; toRef: string }
  | { op: "drag_at"; fromX: number; fromY: number; toX: number; toY: number }
  | { op: "fill_form"; fields: { ref: string; value: string | boolean | string[] }[] }
  | { op: "click" | "hover"; ref: string }
  | { op: "type"; ref: string; text: string; submit?: boolean }
  | { op: "select"; ref: string; values: string[] }
  | { op: "press"; key: string }
  | { op: "scroll"; ref?: string; dy: number }
  | { op: "upload"; ref: string; path: string }
  | { op: "click_at"; x: number; y: number }
  | { op: "type_at"; x: number; y: number; text: string }
  | {
      op: "wait";
      text?: string;
      ref?: string;
      navigation?: boolean;
      urlContains?: string;
      download?: boolean;
      timeoutMs: number;
    }
  | { op: "screenshot"; fullPage?: boolean; maxBytes: number }
  /**
   * Answers the conversation's pending dialog `dialogId` (dialogs spec §5): refused when it is not
   * a pending dialog of one of the conversation's own tabs, or when `message` does not match its
   * quote ({@link dialogMessageMatches}). Runs beside the action queue (the action that opened the
   * dialog may still be pending); refused while the person holds control. `text` only for a
   * prompt. An auth dialog takes only `dismiss`.
   */
  | { op: "dialog"; dialogId: string; message: string; action: "accept" | "dismiss"; text?: string }
  /**
   * The plugin server's handoff bookkeeping (not agent input, so allowed during a takeover). Per
   * conversation: the daemon keeps at most one pending handoff per conversation, the latest notice
   * wins, and a clear removes it only when its callId matches. Any other request of the same
   * conversation drops it (its run moved on); requests of other conversations leave it. Viewers
   * of the conversation's tree see it in `state.handoffs`. `handback` (the person answered Done)
   * also ends a takeover, so the request that follows is not refused as taken over.
   */
  | { op: "handoff_notice"; callId: string; message: string }
  | { op: "handoff_clear"; callId: string; handback?: boolean }
  /**
   * Long waits (browser long waits spec §6.2): the plugin server's bookkeeping of a parked
   * browser_wait, not agent input (allowed during a takeover, never queued behind actions, never
   * drops a pending handoff). `watch_start` arms a watch on the conversation's active tab
   * (idempotent per `watchId`) that latches the first outcome within `remainingMs` (the device's
   * clock); `watch_poll` returns the latched state and is its heartbeat; `watch_end` returns it
   * and forgets the watch. A pending watch is the conversation's park. Neither `watch_start` nor
   * `watch_poll` takes the hand back note or the conversation's unreported notes; `watch_end`
   * does, as an ordinary reply.
   */
  | { op: "watch_start"; watchId: string; condition: WaitCondition; remainingMs: number }
  | { op: "watch_poll"; watchId: string }
  | { op: "watch_end"; watchId: string };

/** Operations introduced by the browser developer tools. All require a dialog-free active tab. */
// capybara:allow-module-state read-only operation list
export const DEVTOOLS_OPS: readonly ToolOp["op"][] = [
  "console",
  "network",
  "pdf",
  "viewport",
  "permissions",
  "evaluate",
  "storage",
  "drag",
  "drag_at",
  "fill_form",
];

/** A request as it travels on the socket: an operation and its conversation. */
export type ToolRequest = ToolOp & RequestConversation;

/**
 * Why a request failed. `restart`: the browser was just installed into the provider's install
 * directory and sealed; the daemon exits and the plugin starts the service again. `unreachable`:
 * a navigation could not load its page (a net error, or no page within the navigation's time,
 * after which the navigation was stopped); the message names the host and what the device's
 * network answered for it. `network_unavailable`: the device's network proxy itself cannot be
 * reached (the device's network is down or being set up), whatever the address.
 */
export type ToolErrorCode =
  | "taken_over"
  /** The tab is blocked by a pending JS dialog; the message is {@link blockedByDialogText}. */
  | "dialog_open"
  | "no_such_ref"
  | "timeout"
  | "site_access"
  | "blocked"
  | "unreachable"
  | "network_unavailable"
  | "failed"
  | "restart"
  /**
   * The daemon's first start is still installing the browser (download and unpacking): the
   * message says how far it got; the plugin retries for a while, then passes it on.
   */
  | "installing";

/**
 * The calling conversation's own tab count after the request, and MAX_TABS_PER_CONVERSATION. On
 * every reply (ok or not) of a request that named its conversation; the plugin server turns it
 * into the result's last line.
 */
export interface TabCount {
  open: number;
  max: number;
}

/**
 * A host the device's network proxy refused during a request, with the refused port and the layer
 * that refused it: `address` when the proxy said the destination's address is closed (a name
 * resolving to a private or local address, or a closed IP literal: no host grant reaches it), else
 * `device` (the device's network settings). `class: "loopback"` marks an `address` refusal of
 * `localhost`, `127.0.0.1` or `[::1]` (the proxy's, or the daemon's own for a tab whose root does
 * not hold the port): a port the conversation can be granted. The plugin server reports these to
 * the kernel as they are.
 */
export interface BlockedHost {
  host: string;
  port: number;
  layer: "device" | "address";
  class?: "loopback";
}

export type ToolReply =
  | {
      ok: true;
      /** The conversation's active tab; absent when the conversation has no tab. */
      page?: { url: string; title: string; tabId: string; viewport?: BrowserViewport };
      text?: string;
      /** base64 JPEG */
      image?: string;
      blockedHosts: BlockedHost[];
      /**
       * Set on this conversation's first ok reply after a takeover that concerned it ended (it
       * owned a tab when the takeover began, or the person used one of its tabs): when the person
       * took control (ISO).
       */
      userControlledSince?: string;
      tabs?: TabCount;
      /** The watch of a `watch_start` / `watch_poll` / `watch_end` request. */
      watch?: WatchState;
      /** A pending dialog of the calling conversation's tabs (its active tab's first). */
      dialog?: PendingDialogView;
    }
  | {
      ok: false;
      error: ToolErrorCode;
      /** Present on an initial site_access refusal with an identifiable HTTP(S) origin. */
      siteAccess?: SiteAccessChallenge;
      message: string;
      blockedHosts: BlockedHost[];
      tabs?: TabCount;
    };
