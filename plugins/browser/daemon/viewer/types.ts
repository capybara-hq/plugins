// Shared types, constants, and pure helpers for viewer stream sessions.

import type { Page } from "playwright-core";
import { clip, type SessionEvent } from "../actions.js";
import { VIEWPORT, type ViewerOut } from "../protocol.js";

export interface PageInputDispatch {
  page: Page;
  epoch: number;
  current(): boolean;
  markDispatched(): void;
  markLocal(): void;
}

/**
 * Where a viewer's messages go: JSON messages and binary frames. Both return false while the
 * transport is backed up (the message is still queued, never dropped).
 */
export interface ViewerTransport {
  send(m: ViewerOut): boolean;
  sendFrame(frame: Uint8Array): boolean;
  whenDrained(): Promise<void>;
}

/** How often the daemon pings a viewer (the path's own round trip, for the pacing). */
export const VIEWER_PING_MS = 1000;
/** The longest the first frame's capture may take (a page a dialog holds never answers it). */
export const FIRST_FRAME_MS = 1000;
/** A screencast restart (new quality or scale) waits at least this long after the last one. */
export const RESTART_MIN_MS = 500;
/** Chromium is let encode the next frame at most this often while frames wait for the viewer. */
export const ENCODE_MAX_INTERVAL_MS = 500;
/**
 * A cursor answer later than this is dropped (the next pointer position asks again); the next
 * lookup waits for a late one to settle, so lookups never overlap.
 */
export const CURSOR_TIMEOUT_MS = 200;

export type ScreencastFrame = {
  data: string;
  sessionId: number;
};

export const clampDim = (n: unknown, max: number): number =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(16, Math.min(max, Math.floor(n))) : max;

/** Identifies a pending handoff (a callId is unique only within its conversation's run). */
export const handoffKey = (h: { conversationId: string; callId: string }): string =>
  `${h.conversationId}\u0000${h.callId}`;

/**
 * A viewer's pointer position inside the current viewport (whatever the panel's rounding), or
 * null.
 */
export function point(
  m: { x?: unknown; y?: unknown } | null | undefined,
  vp: { width: number; height: number } = VIEWPORT,
): { x: number; y: number } | null {
  const x = Number(m?.x);
  const y = Number(m?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.max(0, Math.min(vp.width - 1, x)),
    y: Math.max(0, Math.min(vp.height - 1, y)),
  };
}

function clipStateMessage(
  m: Extract<ViewerOut, { t: "state" }>,
): Extract<ViewerOut, { t: "state" }> {
  return {
    ...m,
    tabs: m.tabs.map((t) => ({
      ...t,
      title: clip(t.title, 200),
      url: clip(t.url, 200),
      ...(t.blocker === undefined
        ? {}
        : { blocker: { ...t.blocker, url: clip(t.blocker.url, 200) } }),
    })),
    otherTabs: m.otherTabs.map((t) => ({
      ...t,
      title: clip(t.title, 200),
      url: clip(t.url, 200),
    })),
    handoffs: m.handoffs.map((h) => ({ ...h, message: clip(h.message, 200) })),
    dialogs: m.dialogs.map((d) => ({
      ...d,
      message: clip(d.message, 200),
      ...(d.defaultValue === undefined ? {} : { defaultValue: clip(d.defaultValue, 200) }),
    })),
  };
}

/**
 * A non-frame message cut to the per-message cap (BROWSER_FRAME_MAX_BYTES): long page text is
 * shortened, and a message that still does not fit is dropped (null). Frames are sized when
 * captured.
 */
export function fitViewerMessage(m: ViewerOut, frameMaxBytes: number): ViewerOut | null {
  const fits = (x: ViewerOut) => Buffer.byteLength(JSON.stringify(x)) <= frameMaxBytes;
  if (fits(m)) return m;
  let small: ViewerOut;
  if (m.t === "state") {
    // the icons go first: the strip falls back to its placeholders
    const plain = { ...m, tabs: m.tabs.map(({ favicon: _icon, ...t }) => t) };
    if (fits(plain)) return plain;
    small = clipStateMessage(plain);
  } else if (m.t === "dialog") {
    small = { ...m, message: clip(m.message, 200) };
  } else if (m.t === "blocked") {
    small = { ...m, url: clip(m.url, 200) };
  } else {
    return null;
  }
  return fits(small) ? small : null;
}

/** Converts a root-scoped browser session event into its viewer wire message. */
export function sessionEventToViewerOut(
  e: Exclude<SessionEvent, { type: "state" } | { type: "active" }>,
): ViewerOut {
  if (e.type === "loopback-ports-changed") return { t: "loopback-ports-changed" };
  if (e.type === "blocked") {
    return {
      t: "blocked",
      host: e.host,
      url: e.url,
      ...(e.kind === "loopback" ? { port: e.port, kind: e.kind } : {}),
      ...(e.kind === "loopback" && e.origin !== undefined ? { origin: e.origin } : {}),
    };
  }
  if (e.type === "permission") {
    return {
      t: "permission",
      origin: e.origin,
      permission: e.permission,
      grantable: e.grantable,
    };
  }
  return { t: "dialog", kind: e.kind, message: e.message };
}
