// Shared types, constants, and pure wire helpers for the browser daemon.

import type { Socket } from "node:net";
import {
  encodeServiceMessage,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
  type ServiceNetworkBinding,
} from "@capybara-hq/plugin-sdk";
import type { BrowserContext } from "playwright-core";
import { type BrowserSession, DEFAULT_DOWNLOAD_MAX_BYTES } from "../actions.js";
import type { LaunchHooks, LaunchPlan } from "../chromium.js";
import {
  DEFAULT_FRAME_MAX_BYTES,
  DEVTOOLS_OPS,
  ROLL_CHECK_REQUEST,
  type ToolReply,
} from "../protocol.js";
import type { Clock, DaemonState } from "../state.js";

export interface DaemonOptions {
  /** The unix socket to listen on (`CAPYBARA_SERVICE_SOCKET`). */
  socketPath: string;
  /** The service state directory (`CAPYBARA_SERVICE_STATE`): profile and browsers live here. */
  stateDir: string;
  /** The process environment (proxy variables, BROWSER_FRAME_MAX_BYTES). */
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Where Chromium is installed; default `<stateDir>/browsers` (tests share one download). */
  browsersPath?: string;
  clock?: Clock;
  idleMs?: number;
  /** How long a conversation idles before its tabs close (default CONVERSATION_IDLE_MS). */
  conversationIdleMs?: number;
  /** Called when the daemon has been idle for its idle period. */
  onIdle?: () => void;
  /** How long a reply waits for the downloads its action started (default 10 s). */
  downloadWaitMs?: number;
  /** How long a navigation may take before it is stopped (default 30 s). */
  navigationTimeoutMs?: number;
  /**
   * Called when Chromium exits without the daemon closing it (a crash). The daemon keeps running:
   * the next request or viewer launches Chromium again, reopening the tabs the crash closed.
   */
  onBrowserGone?: () => void;
  /** How long a stop waits for Chromium to close before killing it (default 3 s). */
  browserCloseGraceMs?: number;
  /** Installs and launches Chromium (default: launchChromium); tests make it fail. */
  launch?: (plan: LaunchPlan, hooks?: LaunchHooks) => Promise<BrowserContext>;
  /**
   * How long a request waits for a launch that installs the browser before it answers
   * `installing` (default {@link INSTALL_ANSWER_MS}).
   */
  installAnswerMs?: number;
  /**
   * Called once the first start installed the browser into the provider's install directory and
   * sealed it ({@link BrowserInstalledError}): the process should exit, so the next start (the
   * plugin asks for it) runs the browser read only. Called after the requests waiting on that
   * launch got their `restart` reply, or after {@link SEALED_EXIT_GRACE_MS} when none was waiting.
   */
  onSealed?: () => void;
}

/**
 * How long a request waits for the first start's browser install before it answers `installing`
 * with the download's progress (an install takes from seconds to minutes).
 */
export const INSTALL_ANSWER_MS = 2_000;

/** How long a daemon that sealed its install with no request waiting stays before it exits. */
export const SEALED_EXIT_GRACE_MS = 2_000;

export interface Daemon {
  /**
   * Resolves once Chromium runs; rejects when its first launch fails. The daemon keeps running
   * then: every request answers the cause and launches Chromium again.
   */
  ready: Promise<void>;
  state: DaemonState;
  close(): Promise<void>;
}

/** Names the device's workspace root; the provider sets it for every service (ruling R26). */
export const SERVICE_WORKSPACE_ENV = "CAPYBARA_SERVICE_WORKSPACE";

/**
 * How long a stop waits for Chromium to close (it flushes the profile) before killing it: a stop
 * never hangs on a browser that does not answer.
 */
export const BROWSER_CLOSE_GRACE_MS = 3_000;

/** How often a stop checks whether the closed browser's process is gone. */
export const PROCESS_POLL_MS = 10;

/** The most a stop spends writing the cookie file before it closes the browser. */
export const COOKIE_SAVE_MS = 500;

/**
 * How long a pending handoff answers the roll check busy: a handoff nobody ends (its run was
 * stopped, its conversation never uses the browser again) stays parked, and must not keep an
 * upgraded plugin's service from restarting for good.
 */
export const HANDOFF_HOLDS_ROLL_MS = 30 * 60_000;

/**
 * How long a conversation-deleted notice waits for a browser that is still launching (its tabs
 * are restored by then); the kernel's request gives the answer 10 s.
 */
export const NOTICE_LAUNCH_WAIT_MS = 5_000;

export interface BrowserTarget {
  state: DaemonState;
  browser(): Promise<BrowserSession>;
  browserFor(): Promise<BrowserSession | ToolReply>;
  readonly live: BrowserSession | undefined;
}

export interface PrivateScope extends BrowserTarget {
  binding: ServiceNetworkBinding;
  // The root is only for cleanup. It cannot select a context or a tab.
  deletionRoot: string | undefined;
  updatePorts(next: number[]): void;
  close(): Promise<void>;
}

export interface ViewerStreamEntry {
  id: string;
  root: string;
  state: DaemonState;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// capybara:allow-module-state read-only constant (device service process, not the kernel)
export const REQUEST_OPS = new Set<string>([
  "handoff_notice",
  "handoff_clear",
  "watch_start",
  "watch_poll",
  "watch_end",
  "navigate",
  "tabs",
  "snapshot",
  ...DEVTOOLS_OPS,
  "click",
  "hover",
  "type",
  "select",
  "press",
  "scroll",
  "upload",
  "click_at",
  "type_at",
  "wait",
  "screenshot",
  "dialog",
]);

/** The cap on downloads in progress from BROWSER_DOWNLOAD_MAX_BYTES, else the default. */
export function downloadMaxBytes(env: Record<string, string | undefined>): number {
  const raw = env.BROWSER_DOWNLOAD_MAX_BYTES;
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DOWNLOAD_MAX_BYTES;
}

/** The per-message cap of viewer frames from the environment, else the default. */
export function frameMaxBytes(env: Record<string, string | undefined>): number {
  const raw = env.BROWSER_FRAME_MAX_BYTES;
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 4096 ? Math.min(n, 4 * 1024 * 1024) : DEFAULT_FRAME_MAX_BYTES;
}

export function parseMessage(raw: Uint8Array): unknown {
  try {
    return JSON.parse(dec.decode(raw));
  } catch {
    return undefined;
  }
}

/** Whether a request body is the kernel's roll check ({@link ROLL_CHECK_REQUEST}). */
export function isRollCheck(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { capybara?: unknown }).capybara === JSON.parse(ROLL_CHECK_REQUEST).capybara
  );
}

/**
 * Writes one message; false when the socket is gone or backed up. A message above the service
 * message limit is not sent (`tooLarge` is called): encodeServiceMessage throws a RangeError for it.
 */
export function writeMessage(sock: Socket, value: unknown, tooLarge?: () => void): boolean {
  if (sock.destroyed) return false;
  let framed: Uint8Array;
  try {
    framed = encodeServiceMessage(enc.encode(JSON.stringify(value)));
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    tooLarge?.();
    return false;
  }
  return sock.write(framed);
}

export const failReply = (message: string): ToolReply => ({
  ok: false,
  error: "failed",
  message,
  blockedHosts: [],
});

/** Whether a request names its conversation and the root of its tree (non-empty strings). */
export function namesConversation(raw: object): boolean {
  const r = raw as { conversationId?: unknown; rootConversationId?: unknown };
  return (
    typeof r.conversationId === "string" &&
    r.conversationId !== "" &&
    typeof r.rootConversationId === "string" &&
    r.rootConversationId !== ""
  );
}

/** Whether a payload attempts to supply reserved network-scope override keys. */
export function hasScopeOverrides(value: object): boolean {
  return [
    "scopeId",
    "idleExpiresAt",
    "route",
    "proxy",
    "network",
    "scopes",
    "binding",
    "admission",
  ].some((k) => Object.hasOwn(value, k));
}

export function parseLoopbackPorts(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > LOOPBACK_MAX_PORTS_PER_SERVICE)
    throw new TypeError(`loopbackPorts must list at most ${LOOPBACK_MAX_PORTS_PER_SERVICE} ports`);
  const ports = new Set<number>();
  for (const port of value) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port))
      throw new TypeError("loopbackPorts must list distinct integer ports from 1 to 65535");
    ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** Resolves with `value`, or undefined once `ms` passed. */
export function within<T>(clock: Clock, value: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: unknown;
  return Promise.race([
    value,
    new Promise<undefined>((r) => {
      timer = clock.schedule(() => r(undefined), ms);
    }),
  ]).finally(() => clock.cancel(timer));
}
