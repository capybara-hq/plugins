// Shared constants, viewport profiles, permissions, and site-access primitives for the browser
// daemon protocol. Only type imports, so every side can load it (Node and the browser).

import type {
  SiteAccessAction,
  SiteAccessApproval,
  SiteAccessAsk,
  SiteGrantView,
} from "@capybara-hq/plugin-sdk";

export type { SiteAccessAction, SiteAccessApproval };

/**
 * The kernel's roll check (the SDK's `DEVICE_SERVICE_ROLL_CHECK`): asked before the service is
 * restarted on an upgraded plugin's files. The daemon answers `{ busy, reason? }`, busy while the
 * person holds control or a handoff waits, so the restart waits for a later call.
 */
export const ROLL_CHECK_REQUEST = '{"capybara":"roll-check"}';

/**
 * The reply of a request that was running when Chromium crashed: the daemon stays up and launches
 * it again on the next use, with the tabs that closed in the crash reopened.
 */
export const BROWSER_CRASHED_MESSAGE =
  "The browser in the device stopped unexpectedly while this ran (it crashed). It starts again on the next browser call, with this conversation's tabs reopened; call browser_snapshot to see the page, and retry if the action did not happen.";

/** The note to each conversation whose tabs a relaunch after a crash reopened. */
export const BROWSER_RESTARTED_NOTE =
  "The browser in the device stopped unexpectedly (it crashed) and was started again: this conversation's tabs were reopened at their last addresses, and anything typed into them but not submitted is gone.";

/** A request of a conversation the kernel's notice deleted (or of its tree). */
export const CONVERSATION_DELETED_MESSAGE =
  "This conversation was deleted; its browser tabs are closed.";

/** The failure message of a request without its conversation fields. */
export const NO_CONVERSATION_MESSAGE = "the request names no conversation";

/** How a blocked reply starts when the proxy refused Playwright's browser download hosts. */
export const DOWNLOAD_BLOCKED_PREFIX =
  "The browser could not be downloaded into the device: its network settings block ";

/** The failure reply's message when a reply does not fit in one service message. */
export const REPLY_TOO_LARGE_MESSAGE =
  "The reply was too large to send; ask for less (a smaller maxBytes).";

/** The largest snapshot text, marker included. */
export const SNAPSHOT_MAX_CHARS = 40_000;

/** The daemon stops after this long without requests and without viewers. */
export const IDLE_STOP_MS = 15 * 60_000;

/** A takeover ends this long after the last viewer stream closes (unless one reconnects). */
export const TAKEOVER_GRACE_MS = 60_000;

/** The longest handoff message the daemon keeps. */
export const HANDOFF_MAX_CHARS = 4096;

/**
 * The longest pending parks (a handoff, any conversation's) keep an otherwise idle daemon running,
 * counted from the oldest one (the person may take a while to sign in). The device's own idle
 * suspension can still end it sooner.
 */
export const HANDOFF_KEEPALIVE_MS = 24 * 60 * 60_000;

/** The most tabs the browser keeps open, all conversations together (popups count too). */
export const MAX_TABS = 10;

/** The most tabs one conversation owns (popups count too). */
export const MAX_TABS_PER_CONVERSATION = 6;

/**
 * A conversation's tabs close after this long without a request, a viewer pinning it and a park
 * (equal to the daemon's own idle stop); its per-conversation state goes with them.
 */
export const CONVERSATION_IDLE_MS = 15 * 60_000;

/**
 * At the device's tab cap, a tab of another conversation is closed to make room only when that
 * conversation has been idle (no request) for at least this long (and is not in use).
 */
export const EVICT_MIN_IDLE_MS = 5 * 60_000;

/** `text` cut to at most `max` code points (never half of a surrogate pair). */
export function clipCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join("");
}

/**
 * The agent's viewport: every tool request runs on it (coordinates, screenshots). Only the person
 * may switch to the `phone` profile while holding control, and hand back restores this one before
 * any agent request runs (dialogs spec §7.1).
 */
export const VIEWPORT = { width: 1280, height: 800 } as const;

export const VIEWPORT_MAX = { width: 1920, height: 1440 } as const;

/** The viewport profiles a person in control may choose. */
export type ViewportProfile = "desktop" | "phone";

// capybara:allow-module-state read-only constant (a profile table, never written)
export const VIEWPORT_PROFILES = {
  desktop: { width: VIEWPORT.width, height: VIEWPORT.height, mobile: false, scale: 1 },
  phone: { width: 390, height: 844, mobile: true, scale: 2 },
} as const satisfies Record<
  ViewportProfile,
  { width: number; height: number; mobile: boolean; scale: number }
>;

export type ViewportPreset = ViewportProfile | "laptop" | "tablet" | "phone-landscape";
export interface BrowserViewport {
  width: number;
  height: number;
  mobile: boolean;
  scale: number;
  name: ViewportPreset | "custom";
}

/** The viewport viewers see in `state.viewport` (their input maps through it). */
export interface ViewerViewport {
  width: number;
  height: number;
  mobile: boolean;
}

// capybara:allow-module-state read-only permission allowlist
export const BROWSER_PERMISSIONS = [
  "geolocation",
  "notifications",
  "clipboard-read",
  "clipboard-write",
  "camera",
  "microphone",
] as const;
export type BrowserPermission = (typeof BROWSER_PERMISSIONS)[number];

export interface GeolocationOverride {
  latitude: number;
  longitude: number;
  accuracy: number;
}

/** The permissions a page's denied request is reported for (dialogs spec §6). */
// capybara:allow-module-state read-only constant (an enumeration, never written)
export const REPORTED_PERMISSIONS = [
  "notifications",
  "clipboard-read",
  "geolocation",
  "camera",
  "microphone",
] as const;
export type ReportedPermission = (typeof REPORTED_PERMISSIONS)[number];

/** The ones the person may allow for an origin from the panel. */
// capybara:allow-module-state read-only constant (an enumeration, never written)
export const GRANTABLE_PERMISSIONS: readonly ReportedPermission[] = [
  "notifications",
  "clipboard-read",
];

/** Site action types shared with the kernel's device access crossing. */
// capybara:allow-module-state read-only action list
export const SITE_ACCESS_ACTIONS = [
  "evaluate",
  "storage-read",
  "storage-clear",
  "permission-grant",
] as const;

export function isSiteAction(action: unknown): action is SiteAccessAction {
  return typeof action === "string" && (SITE_ACCESS_ACTIONS as readonly string[]).includes(action);
}

/** The challenge from the daemon, without the service name the plugin server supplies. */
export type SiteAccessChallenge = Omit<SiteAccessAsk, "service">;

/** A live grant the server has verified for this request's root conversation. */
export type SiteAccessGrant = Pick<SiteGrantView, "origin" | "action" | "expiresAt">;
