// The browser daemon (spec §5): a device service listening on its unix socket. A request
// connection carries one tool request of one conversation and gets one reply; a stream connection
// is one viewer, whose first stream message is the kernel's viewer context. Takeover is decided
// here, for every conversation of the device at once (§9, §10).

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  encodeServiceMessage,
  encodeServiceNetworkAck,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
  parseConversationDeleted,
  parseServiceNetworkEnvelope,
  parseServiceRequestEnvelope,
  parseViewerContext,
  ServiceMessageDecoder,
  type ServiceNetworkBinding,
  type ServiceNetworkRoute,
} from "@capybara-hq/plugin-sdk";
import type { BrowserContext } from "playwright-core";
import {
  ActionError,
  BrowserSession,
  DEFAULT_DOWNLOAD_MAX_BYTES,
  type LostTab,
  proxyRefusal,
  TAKEN_OVER_MESSAGE,
} from "./actions.js";
import {
  BrowserInstalledError,
  browserProcessId,
  browserRevision,
  chromiumLaunchPlan,
  HEADLESS_SHELL_NOTE,
  killChromium,
  type LaunchHooks,
  type LaunchPlan,
  launchChromium,
  playwrightDownloadHosts,
  processAlive,
  shippedRevisionNote,
} from "./chromium.js";
import { restoreCookies, saveCookies } from "./cookie-file.js";
import { downloadedBytes, installingMessage } from "./install-progress.js";
import { LoopbackFile } from "./loopback.js";
import { PrivateContexts } from "./private-contexts.js";
import {
  BROWSER_CRASHED_MESSAGE,
  BROWSER_RESTARTED_NOTE,
  CONVERSATION_DELETED_MESSAGE,
  DEFAULT_FRAME_MAX_BYTES,
  DEVTOOLS_OPS,
  DOWNLOAD_BLOCKED_PREFIX,
  MAX_TABS_PER_CONVERSATION,
  NO_CONVERSATION_MESSAGE,
  REPLY_TOO_LARGE_MESSAGE,
  ROLL_CHECK_REQUEST,
  type ToolReply,
  type ToolRequest,
  type ViewerIn,
} from "./protocol.js";
import {
  RESTORE_MAX_AGE_MS,
  type SavedSession,
  SESSION_FILE_VERSION,
  SessionFile,
  withoutTree,
} from "./session-file.js";
import { type Clock, DaemonState, systemClock } from "./state.js";
import { ViewerSession } from "./viewer.js";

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

export { TAKEN_OVER_MESSAGE };

/** Names the device's workspace root; the provider sets it for every service (ruling R26). */
export const SERVICE_WORKSPACE_ENV = "CAPYBARA_SERVICE_WORKSPACE";

/**
 * How long a stop waits for Chromium to close (it flushes the profile) before killing it: a stop
 * never hangs on a browser that does not answer.
 */
export const BROWSER_CLOSE_GRACE_MS = 3_000;

/** How often a stop checks whether the closed browser's process is gone. */
const PROCESS_POLL_MS = 10;

/** The most a stop spends writing the cookie file before it closes the browser. */
const COOKIE_SAVE_MS = 500;

const enc = new TextEncoder();
const dec = new TextDecoder();

// capybara:allow-module-state read-only constant (device service process, not the kernel)
const REQUEST_OPS = new Set<string>([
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
  "loopback_ports",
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

function parse(raw: Uint8Array): unknown {
  try {
    return JSON.parse(dec.decode(raw));
  } catch {
    return undefined;
  }
}

/**
 * Writes one message; false when the socket is gone or backed up. A message above the service
 * message limit is not sent (`tooLarge` is called): encodeServiceMessage throws a RangeError for it.
 */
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
const NOTICE_LAUNCH_WAIT_MS = 5_000;

/** Whether a request body is the kernel's roll check ({@link ROLL_CHECK_REQUEST}). */
function isRollCheck(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { capybara?: unknown }).capybara === JSON.parse(ROLL_CHECK_REQUEST).capybara
  );
}

function write(sock: Socket, value: unknown, tooLarge?: () => void): boolean {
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

const fail = (message: string): ToolReply => ({
  ok: false,
  error: "failed",
  message,
  blockedHosts: [],
});

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const clock = opts.clock ?? systemClock;
  const frameCap = frameMaxBytes(opts.env);
  const plan = chromiumLaunchPlan({
    stateDir: opts.stateDir,
    env: opts.env,
    platform: opts.platform ?? process.platform,
    ...(opts.browsersPath === undefined ? {} : { browsersPath: opts.browsersPath }),
  });
  mkdirSync(opts.stateDir, { recursive: true });

  let closing = false;
  const sessionFile = new SessionFile(opts.stateDir, clock);
  /** The session to restore at the first launch (a deleted conversation's part dropped). */
  let saved = sessionFile.read();
  /** The running browser session, once its launch finished (the tab counts read it). */
  let live: BrowserSession | undefined;
  /**
   * The local ports each conversation tree holds, by its root: replaced by every request that
   * carries `loopbackPorts` (the kernel's live grants, resent whole each time), and kept in
   * `<state>/loopback-ports.json` so a restart (a grant changes the service's network, which
   * restarts it) keeps them until the next request or the panel's refresh.
   */
  const loopbackFile = new LoopbackFile(opts.stateDir);
  const loopbackByRoot = loopbackFile.load(clock.now());
  const setLoopback = (root: string, ports: number[] | undefined) => {
    const previous = loopbackByRoot.get(root)?.ports;
    const next = new Set(ports);
    if (ports === undefined) loopbackByRoot.delete(root);
    else loopbackByRoot.set(root, { ports: next, at: clock.now() });
    loopbackFile.save(loopbackByRoot);
    if ((previous?.size ?? 0) !== next.size || [...next].some((port) => !previous?.has(port))) {
      live?.loopbackPortsChanged(root);
    }
  };
  const state = new DaemonState({
    clock,
    ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
    ...(opts.conversationIdleMs === undefined
      ? {}
      : { conversationIdleMs: opts.conversationIdleMs }),
    onIdle: () => {
      // an idle stop ends the session for good: nothing to restore at the next start
      sessionFile.forget();
      opts.onIdle?.();
    },
    onConversationIdle: (conversationId) => {
      void live?.closeConversation(conversationId);
    },
  });
  // A daemon restarted moments ago (a network change restarts the service) gets its pending
  // handoffs and parks back: the person's questions are still open in their conversations.
  if (saved !== undefined) sessionFile.restoreState(state, saved);

  const launch = opts.launch ?? launchChromium;
  /** The browser download's size, once the installing launch reports it. */
  let downloadTotal: number | undefined;
  const launchHooks: LaunchHooks = {
    onDownloadTotal: (bytes) => {
      downloadTotal = bytes;
    },
  };
  const closeGraceMs = opts.browserCloseGraceMs ?? BROWSER_CLOSE_GRACE_MS;
  let current: Promise<BrowserSession> | undefined;
  /**
   * The process id of the browser `current` launched, asked right after its launch (stopBrowser
   * kills it); dropped when that browser closes or its launch fails.
   */
  let running:
    | { launch: Promise<BrowserSession>; pid: number | undefined; ctx: BrowserContext }
    | undefined;
  let restored = false;
  /** The conversations to tell, after the next restore, that a crash reopened their tabs. */
  let crashNotes = new Set<string>();
  /** Sessions whose browser crashed: a request that ran on one answers BROWSER_CRASHED_MESSAGE. */
  const crashed = new WeakSet<BrowserSession>();
  /** The viewer streams (a crash ends them: each viewer is bound to its browser's session). */
  const streams = new Map<Socket, { id: string; root: string; state: DaemonState }>();
  function disconnect(id: string) {
    for (const [sock, stream] of streams) if (stream.id === id) sock.destroy();
  }

  /** Resolves with `value`, or undefined once `ms` passed. */
  function within<T>(value: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: unknown;
    return Promise.race([
      value,
      new Promise<undefined>((r) => {
        timer = clock.schedule(() => r(undefined), ms);
      }),
    ]).finally(() => clock.cancel(timer));
  }

  /**
   * Keeps the tabs a crash closed for the next launch to reopen, each for its owner, the active
   * ones active again (the session file's shape; the crash's own saves already dropped them).
   */
  function reopenAfterCrash(session: BrowserSession, lost: LostTab[]): void {
    if (lost.length === 0) return;
    const conversations: SavedSession["conversations"] = [];
    for (const t of lost) {
      if (conversations.some((c) => c.id === t.owner)) continue;
      const active = lost.findLastIndex((x) => x.owner === t.owner && x.active);
      const viewport = session.savedViewport(t.owner);
      const geolocation = session.savedGeolocation(t.owner);
      conversations.push({
        id: t.owner,
        root: t.root,
        ...(active < 0 ? {} : { active }),
        ...(viewport === undefined ? {} : { viewport }),
        ...(geolocation === undefined ? {} : { geolocation }),
      });
    }
    saved = {
      version: SESSION_FILE_VERSION,
      savedAt: clock.now(),
      tabs: lost.map((t) => ({ url: t.url, owner: t.owner, root: t.root })),
      conversations,
    };
    restored = false;
    crashNotes = new Set(lost.map((t) => t.owner));
  }

  /**
   * The running browser, launched on first use. A failed launch is not kept: the next caller
   * launches again (a download the network refused may be allowed by then).
   */
  function browser(): Promise<BrowserSession> {
    if (current !== undefined) return current;
    if (closing) return Promise.reject(new Error("The browser daemon is stopping."));
    const starting: Promise<BrowserSession> = launch(plan, launchHooks).then(async (ctx) => {
      let pid: number | undefined;
      let failed = false;
      try {
        return await sessionOn(
          ctx,
          (id) => {
            pid = id;
          },
          () => failed,
        );
      } catch (e) {
        // Chromium runs but the session could not be set up: close it (killed after the grace)
        // and fail this launch with the original error; the next caller launches again
        failed = true;
        await closeOrKill(ctx.close(), () => pid);
        throw e;
      }
    });
    current = starting;
    starting.catch(() => {
      if (current === starting) current = undefined;
      live = undefined;
      if (running?.launch === starting) running = undefined;
    });
    return starting;

    /** The session on a launched browser: process id, close watch, tabs restored, saves. */
    async function sessionOn(
      ctx: BrowserContext,
      setPid: (pid: number | undefined) => void,
      failed: () => boolean,
    ): Promise<BrowserSession> {
      // before the process id lookup: a Chromium that exits during it is still reported
      let gone = false;
      let pid: number | undefined;
      let session: BrowserSession | undefined;
      /** Undoes this session's listeners on the shared state (a crashed one must not save). */
      const unlisten: (() => void)[] = [];
      ctx.on("close", () => {
        gone = true;
        if (running?.launch === starting) running = undefined;
        if (closing || failed()) return;
        // Chromium went away on its own (a crash): the daemon stays and launches it again on the
        // next use; a launch still setting up fails on its own and is retried the same way
        if (current === starting) current = undefined;
        for (const off of unlisten.splice(0)) off();
        if (session !== undefined) {
          crashed.add(session);
          if (live === session) live = undefined;
          reopenAfterCrash(session, session.lostTabs());
        }
        // the crashed browser's leftover processes (its group) go with it
        if (pid !== undefined) killChromium(pid);
        // each viewer shows the crashed session: the panel reconnects to the next one
        for (const [s, stream] of streams) if (stream.state === state) s.destroy();
        opts.onBrowserGone?.();
      });
      pid = await within(browserProcessId(ctx), BROWSER_CLOSE_GRACE_MS);
      setPid(pid);
      if (!gone) running = { launch: starting, pid, ctx };
      const workspace = opts.env[SERVICE_WORKSPACE_ENV];
      session = new BrowserSession(ctx, {
        canShare: (owner) => owner === undefined || scopes.isShared(owner),
        proxy: plan.proxy,
        clock,
        usage: state,
        // a pending long wait's watch is its conversation's park
        parks: state,
        singleProcess: plan.build === "chromium-headless-shell",
        loopbackPorts: (root) => loopbackByRoot.get(root)?.ports,
        workspace: workspace === undefined || workspace === "" ? undefined : workspace,
        downloadsTmp: plan.downloadsTmp,
        downloadMaxBytes: downloadMaxBytes(opts.env),
        ...(opts.downloadWaitMs === undefined ? {} : { downloadWaitMs: opts.downloadWaitMs }),
        ...(opts.navigationTimeoutMs === undefined
          ? {}
          : { navigationTimeoutMs: opts.navigationTimeoutMs }),
      });
      await session.ready;
      // hand back restores each conversation’s viewport ahead of every conversation's next request (the
      // listener runs inside the hand back, before any request can pass the control check)
      const s = session;
      unlisten.push(
        state.onChange(() => {
          if (state.control === "agent") void s.setProfile().catch(() => undefined);
        }),
      );
      // a shipped browser of another revision runs: the next tool result says so
      if (plan.shippedDir !== undefined)
        session.note(shippedRevisionNote(plan.shippedDir, browserRevision(plan.build)));
      // macOS on an older capybara-device: the headless shell runs; the next tool result says how
      // to get the full browser
      if (plan.build === "chromium-headless-shell" && opts.browsersPath === undefined)
        session.note(HEADLESS_SHELL_NOTE);
      // A launch that finishes after a stop only gets closed (stopBrowser): no tabs restored and
      // no saves, which would write back the session file an idle stop just forgot.
      if (!closing) await restoreCookies(ctx, opts.stateDir);
      let reopened = false;
      if (!restored && !closing) {
        restored = true;
        if (saved !== undefined) await sessionFile.restoreTabs(session, saved);
        // the tabs a crash closed are open again: their conversations' next replies say so
        reopened = crashNotes.size > 0;
        for (const conv of crashNotes) session.noteTo(conv, BROWSER_RESTARTED_NOTE);
        crashNotes = new Set();
      }
      if (!closing && !gone) {
        const save = () => sessionFile.save(s, state);
        unlisten.push(session.on(save), state.onChange(save));
        // the reopened tabs are the session now (the crash's last saves had none of them)
        if (reopened) save();
      }
      if (!failed() && !gone) live = session;
      return session;
    }
  }

  /**
   * Waits for a closing browser at most the grace, then kills it by its process id (when known)
   * and waits at most one more grace: neither a stop nor a failed launch hangs on Chromium.
   */
  async function closeOrKill(
    closingBrowser: Promise<unknown>,
    pid: () => number | undefined,
  ): Promise<void> {
    const done = closingBrowser.then(
      () => true,
      () => true,
    );
    if ((await within(done, closeGraceMs)) === true) return;
    const id = pid();
    if (id === undefined) return;
    killChromium(id);
    // Playwright sees the process exit and finishes the close; a process that does not die
    // (D state) is left to the service's exit, where Playwright kills its group
    await within(done, closeGraceMs);
  }

  /** The failure reply of a launch that failed, with the download hosts the proxy refuses. */
  async function launchFailure(e: unknown): Promise<ToolReply> {
    // installed and sealed: this process may not run it; the plugin starts the service again
    if (e instanceof BrowserInstalledError)
      return { ok: false, error: "restart", message: e.message, blockedHosts: [] };
    // no read-only place for the browser: no download would help
    if (plan.unavailable !== undefined) return fail(plan.unavailable);
    const cause = e instanceof Error ? e.message.split("\n")[0] : String(e);
    const proxy = plan.proxy;
    const refused =
      proxy === undefined
        ? []
        : (
            await Promise.all(
              playwrightDownloadHosts(opts.env).map(async (host) => {
                const layer = await proxyRefusal(proxy, host, 443);
                return layer === null ? undefined : { host, port: 443, layer };
              }),
            )
          ).filter((h) => h !== undefined);
    if (refused.length > 0)
      return {
        ok: false,
        error: "blocked",
        message: `${DOWNLOAD_BLOCKED_PREFIX}${refused.map((r) => r.host).join(", ")}.`,
        blockedHosts: refused,
      };
    return fail(
      `The browser could not start in the device: ${cause}. The next browser call tries again.`,
    );
  }

  /**
   * The browser for a request, or the reply to give instead: a launch's failure, or `installing`
   * while this process installs the browser into the provider's unsealed install directory and
   * that has not finished within {@link INSTALL_ANSWER_MS} (never a request left waiting on a
   * download of minutes; the plugin retries).
   */
  async function browserFor(): Promise<BrowserSession | ToolReply> {
    const starting = browser();
    if (plan.install?.sealed !== false) {
      try {
        return await starting;
      } catch (e) {
        return launchFailure(e);
      }
    }
    const settled = await within(
      starting.then(
        (session) => ({ session }),
        (error: unknown) => ({ error }),
      ),
      opts.installAnswerMs ?? INSTALL_ANSWER_MS,
    );
    if (settled === undefined) {
      const tmp = opts.env.TMPDIR;
      const downloaded = tmp === undefined || tmp === "" ? undefined : downloadedBytes(tmp);
      return {
        ok: false,
        error: "installing",
        message: installingMessage({
          ...(downloaded === undefined ? {} : { downloaded }),
          ...(downloadTotal === undefined ? {} : { total: downloadTotal }),
        }),
        blockedHosts: [],
      };
    }
    if ("error" in settled) return launchFailure(settled.error);
    return settled.session;
  }

  /**
   * Closes Chromium; one that has not closed within the grace is killed, and the stop waits at
   * most one more grace for that. A launch still running after the grace (an install included)
   * is abandoned: it closes in the background when it finishes, and in the service the process
   * exit ends it (an unfinished install has no marker, so the next start installs again).
   */
  async function stopBrowser(): Promise<void> {
    const starting = current;
    if (starting === undefined) return;
    // read before the close: the browser's close event drops `running`
    const r = running?.launch === starting ? running : undefined;
    const pid = r?.pid;
    // first, and outside the close grace: the service's SIGKILL can land in the middle of
    // Chromium's own write
    if (r !== undefined) await within(saveCookies(r.ctx, opts.stateDir), COOKIE_SAVE_MS);
    await closeOrKill(
      starting.then(
        async (session) => {
          await session.close();
          // Playwright may report the close before the process is done flushing the profile
          // (cookies): a restart on the same profile must not start before the process is gone
          if (pid !== undefined) await processGone(pid);
        },
        () => undefined,
      ),
      () => pid,
    );
  }

  /** Resolves once no process has the id (polled: the process is Playwright's child, not ours to await). */
  async function processGone(pid: number): Promise<void> {
    while (processAlive(pid)) await new Promise<void>((r) => clock.schedule(r, PROCESS_POLL_MS));
  }

  const ready = browser().then(() => undefined);
  ready.catch((e: unknown) => {
    // the start installed and sealed the browser: exit once the requests waiting on it answered
    // (each restart reply ends the process as well), or soon when none was waiting
    if (e instanceof BrowserInstalledError)
      clock.schedule(() => opts.onSealed?.(), SEALED_EXIT_GRACE_MS);
  });

  const shared = {
    state,
    browser,
    browserFor,
    get live() {
      return live;
    },
  };
  type Target = typeof shared;

  function isolated(binding: ServiceNetworkBinding) {
    let session: BrowserSession | undefined;
    let ctx: BrowserContext | undefined;
    let starting: Promise<BrowserSession> | undefined;
    let closed = false;
    let ports = new Set<number>();
    const state = new DaemonState({
      clock,
      // PrivateContexts enforces the kernel deadline independently of parks.
      onIdle: () => {},
      onConversationIdle: () => {},
    });
    const { proxy, conversationId } = binding;
    // An empty Playwright profile creates a fresh temporary directory. No shared
    // cookies, saved tabs, loopback grants or inherited proxy bypass list.
    const start = async () => {
      ctx = await launch({
        ...plan,
        profileDir: "",
        proxy: undefined,
        proxyAuth: proxy,
        args: [...plan.args.filter((arg) => !arg.startsWith("--proxy-")), "--disable-quic"],
        env: {
          ...plan.env,
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
          NO_PROXY: "",
          http_proxy: "",
          https_proxy: "",
          all_proxy: "",
          no_proxy: "",
        },
      });
      ctx.on("close", () => {
        if (!closed) {
          closed = true;
          disconnect(conversationId);
          void scopes.forget((s) => s.binding === binding).catch(() => undefined);
        }
      });
      if (closed) throw new Error("Private browser retired");
      const url = new URL(proxy.server);
      url.username = proxy.username;
      url.password = proxy.password;
      const s = new BrowserSession(ctx, {
        tabPrefix: `p${randomUUID()}-`,
        canShare: () => false,
        loopbackPorts: (root) => (root === conversationId ? ports : undefined),
        proxy: url.href,
        clock,
        usage: state,
        parks: state,
        singleProcess: plan.build === "chromium-headless-shell",
        downloadsTmp: plan.downloadsTmp,
        ...(opts.navigationTimeoutMs === undefined
          ? {}
          : { navigationTimeoutMs: opts.navigationTimeoutMs }),
      });
      session = s;
      await s.ready;
      if (closed) throw new Error("Private browser retired");
      state.onChange(() => {
        if (state.control === "agent") void s.setProfile().catch(() => undefined);
      });
      return s;
    };
    const browser = (): Promise<BrowserSession> => {
      if (closed) return Promise.reject(new Error("Private browser retired"));
      if (!starting) {
        shared.state.requestStarted();
        starting = start();
        void starting.catch(() => {
          if (!closed)
            void scopes.forget((scope) => scope.binding === binding).catch(() => undefined);
        });
      }
      return starting;
    };
    return {
      binding,
      // The root is only for cleanup. It cannot select a context or a tab.
      deletionRoot: undefined as string | undefined,
      // This tab gate can only restrict the device proxy's independently
      // authenticated, expiring port grants.
      updatePorts(next: number[]) {
        const changed = ports.size !== next.length || next.some((p) => !ports.has(p));
        ports = new Set(next);
        if (changed) session?.loopbackPortsChanged(conversationId);
      },
      state,
      browser,
      get live() {
        return session;
      },
      browserFor: () => browser().catch(() => fail("Private browser unavailable.")),
      async close() {
        closed = true;
        state.dispose();
        if (starting) shared.state.requestEnded();
        if (!ctx) await starting?.catch(() => undefined);
        if (session) await session.close();
        else await ctx?.close();
      },
    };
  }
  const scopes: PrivateContexts<ReturnType<typeof isolated>> = new PrivateContexts(
    clock,
    isolated,
    disconnect,
  );
  const overrides = (value: object) =>
    [
      "scopeId",
      "idleExpiresAt",
      "route",
      "proxy",
      "network",
      "scopes",
      "binding",
      "admission",
    ].some((k) => Object.hasOwn(value, k));

  /**
   * Handoff bookkeeping from the plugin server, for the request's conversation: not agent input,
   * so allowed during a takeover. Never opens a tab.
   */
  async function handoffOp(
    { state, browserFor }: Target,
    req: Extract<ToolRequest, { op: "handoff_notice" | "handoff_clear" }>,
  ): Promise<ToolReply> {
    if (typeof req.callId !== "string" || req.callId === "")
      return fail("The handoff needs a callId.");
    const conv = req.conversationId;
    if (req.op === "handoff_notice") {
      if (typeof req.message !== "string") return fail("The handoff notice needs a message.");
      state.noticeHandoff(conv, req.rootConversationId, req.callId, req.message);
    } else {
      state.clearHandoff(conv, req.callId);
      // the person answered Done: they are finished with the browser, so a takeover they still
      // hold ends here and the snapshot the plugin asks for next is not refused
      if (req.handback === true) state.handback();
    }
    const session = await browserFor();
    if (!(session instanceof BrowserSession)) return session;
    const page = session.currentPage(conv);
    return {
      ok: true,
      ...(page === undefined ? {} : { page: await session.pageInfo(page) }),
      blockedHosts: [],
    };
  }

  /**
   * A long wait's bookkeeping from the plugin server (browser long waits spec §6.2): not agent
   * input, so allowed during a takeover, never queued behind actions and never dropping a pending
   * handoff. `watch_start` and `watch_poll` take neither the hand back note nor the conversation's
   * unreported notes (their replies are discarded by the kernel); `watch_end` is an ordinary
   * reply that does. A poll never starts the browser: without one the watch is unknown.
   */
  async function watchOp(
    { state, browserFor, live }: Target,
    req: Extract<ToolRequest, { op: "watch_start" | "watch_poll" | "watch_end" }>,
  ): Promise<ToolReply> {
    if (typeof req.watchId !== "string" || req.watchId === "")
      return fail("The watch needs a watchId.");
    if (req.op === "watch_poll") {
      const session = live;
      return {
        ok: true,
        watch: session === undefined ? { state: "unknown" } : session.watchPoll(req),
        blockedHosts: [],
      };
    }
    const session = await browserFor();
    if (!(session instanceof BrowserSession)) return session;
    if (req.op === "watch_end") {
      const reply = await session.run(req);
      if (reply.ok) {
        const since = state.takeHandbackNote(req.conversationId);
        if (since !== undefined) reply.userControlledSince = since;
      }
      return reply;
    }
    let watch: ReturnType<BrowserSession["watchStart"]>;
    try {
      watch = session.watchStart(req);
    } catch (e) {
      if (e instanceof ActionError)
        return { ok: false, error: e.code, message: e.message, blockedHosts: [] };
      throw e;
    }
    const page = session.currentPage(req.conversationId);
    return {
      ok: true,
      ...(page === undefined ? {} : { page: await session.pageInfo(page) }),
      watch,
      blockedHosts: [],
    };
  }

  /** Whether a request names its conversation and the root of its tree (non-empty strings). */
  const namesConversation = (raw: object): boolean => {
    const r = raw as { conversationId?: unknown; rootConversationId?: unknown };
    return (
      typeof r.conversationId === "string" &&
      r.conversationId !== "" &&
      typeof r.rootConversationId === "string" &&
      r.rootConversationId !== ""
    );
  };

  async function handleRequest(raw: unknown, route?: ServiceNetworkRoute): Promise<ToolReply> {
    if (
      typeof raw !== "object" ||
      raw === null ||
      !REQUEST_OPS.has(String((raw as { op?: unknown }).op))
    ) {
      return fail("Unknown browser request.");
    }
    // no compatibility with a plugin server that does not name the conversation (pre-0.1.0)
    if (!namesConversation(raw)) return fail(NO_CONVERSATION_MESSAGE);
    const body = raw as ToolRequest;
    const scope = scopes.get(body.conversationId);
    if (
      overrides(raw) ||
      Object.hasOwn(raw, "browserScopeId") ||
      route?.scopeId !== scope?.binding.scopeId ||
      (route && route.conversationId !== body.conversationId)
    )
      return fail("Invalid browser conversation route.");
    const target = scope ?? shared;
    const { state } = target;
    const req = scope ? { ...body, rootConversationId: body.conversationId } : body;
    // the panel's refresh names a conversation, not its tree: the root the daemon knows for it
    const refresh = req.op === "loopback_ports";
    const root = refresh
      ? (state.rootOf(req.conversationId) ?? req.conversationId)
      : req.rootConversationId;
    const conv = req.conversationId;
    const deletedIn = () =>
      deletedTree(conv) ??
      deletedTree(req.rootConversationId) ??
      deletedTree(scope?.deletionRoot ?? root);
    // a deleted tree's set is never saved again (a refresh read before the deletion)
    if (deletedIn() !== undefined) return fail(CONVERSATION_DELETED_MESSAGE);
    if (req.loopbackPorts !== undefined || refresh) {
      try {
        const ports = parseLoopbackPorts(req.loopbackPorts);
        if (scope) scope.updatePorts(ports);
        else setLoopback(root, ports);
      } catch (e) {
        scope?.updatePorts([]);
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
    if (refresh) return { ok: true, blockedHosts: [] };
    // in use from arrival to reply (queued requests and wait included): adopt is refused meanwhile
    if (scope) state.requestStarted();
    state.requestArrived(conv, req.rootConversationId);
    let reply: ToolReply;
    try {
      reply = await conversationRequest(req, target);
    } catch (e) {
      reply = fail(
        scope
          ? "Private browser request failed."
          : e instanceof ActionError
            ? e.message
            : String(e),
      );
    } finally {
      state.requestFinished(conv);
      if (scope) state.requestEnded();
      // deleted while the request ran: a tab it opened after the notice closes now
      const tree = deletedIn();
      if (tree !== undefined) void forgetDeleted(tree).catch(() => undefined);
    }
    // the conversation's own tab count after the request (the result's last line)
    if (scope && scopes.get(conv) !== scope) return fail("Browser scope changed.");
    return {
      ...reply,
      tabs: { open: target.live?.countOf(conv) ?? 0, max: MAX_TABS_PER_CONVERSATION },
    };
  }

  async function conversationRequest(req: ToolRequest, target: Target): Promise<ToolReply> {
    const { state, browserFor } = target;
    if (req.op === "handoff_notice" || req.op === "handoff_clear") return handoffOp(target, req);
    if (req.op === "watch_start" || req.op === "watch_poll" || req.op === "watch_end")
      return watchOp(target, req);
    // A browser tool call after a handoff notice means that conversation's run moved on: a run
    // aborted while waiting never sends handoff_clear, so the notice would stay up. Other
    // conversations' handoffs stay.
    state.dropHandoff(req.conversationId);
    if (state.control === "user" && req.op !== "wait") {
      return { ok: false, error: "taken_over", message: TAKEN_OVER_MESSAGE, blockedHosts: [] };
    }
    const session = await browserFor();
    if (!(session instanceof BrowserSession)) return session;
    let reply = await session.run(req, { takenOver: () => state.control === "user" });
    // the browser crashed under the request: what it did is unknown, and the next call relaunches
    if (!reply.ok && crashed.has(session))
      reply = { ...fail(BROWSER_CRASHED_MESSAGE), blockedHosts: reply.blockedHosts };
    if (reply.ok) {
      const since = state.takeHandbackNote(req.conversationId);
      if (since !== undefined) reply.userControlledSince = since;
    }
    return reply;
  }

  const sockets = new Set<Socket>();

  function onConnection(sock: Socket): void {
    sockets.add(sock);
    const decoder = new ServiceMessageDecoder();
    let kind: "request" | "stream" | undefined;
    /** A stream's viewer context (its first stream message, written by the kernel). */
    let context: { conversationId: string; rootConversationId: string } | undefined;
    let route: ServiceNetworkRoute | undefined;
    let target: Target = shared;
    let handled = false;
    let viewer: ViewerSession | undefined;
    // set when this connection counted itself as a viewer: every open is balanced by one close,
    // also when the socket closes before Chromium is ready and no ViewerSession exists
    let opened = false;
    let viewerChain: Promise<void> = Promise.resolve();

    // Pin the admitted object as well as its scope ID. A fresh publication
    // can replace the proxy while Chromium is starting or a frame is queued.
    const viewerCurrent = () => {
      if (sock.destroyed || !context) return false;
      try {
        if ((scopes.get(context.conversationId) ?? shared) === target) return true;
      } catch {
        // An expired or partially installed scope cannot serve this stream.
      }
      sock.destroy();
      return false;
    };

    const end = () => {
      sockets.delete(sock);
      streams.delete(sock);
      if (viewer !== undefined) {
        const v = viewer;
        viewer = undefined;
        void v.close();
      }
      if (opened) {
        opened = false;
        state.viewerClosed();
        if (target !== shared) target.state.viewerClosed();
      }
    };
    sock.on("close", end);
    sock.on("error", () => sock.destroy());

    const onMessage = (raw: Uint8Array) => {
      if (handled || sock.destroyed) return;
      if (kind === undefined) {
        const first = parse(raw) as { kind?: unknown } | undefined;
        if (first?.kind === "network") {
          handled = true;
          const input = parseServiceNetworkEnvelope(raw);
          if (
            !input ||
            input.scopes.some((binding) => deletedTree(binding.conversationId) !== undefined)
          ) {
            sock.destroy();
            return;
          }
          const { service, epoch, revision } = input;
          scopes
            .apply(input)
            .then(() => {
              live?.sharingChanged();
              sock.end(encodeServiceMessage(encodeServiceNetworkAck({ service, epoch, revision })));
            })
            .catch(() => sock.destroy());
        } else if (first?.kind === "stream" && Object.keys(first).length === 1) kind = "stream";
        else {
          const envelope = parseServiceRequestEnvelope(raw);
          if (!envelope || envelope.admission) {
            sock.destroy();
            return;
          }
          route = envelope.route;
          kind = "request";
        }
        return;
      }
      if (kind === "stream" && context === undefined) {
        // the kernel writes the viewer context as the first stream message; anything else (an
        // older kernel, a panel's own message) closes the stream, and a later message of that
        // shape is never read as context
        const ctx = parseViewerContext(raw);
        // a deleted conversation's viewer (the kernel closes it too) is never served
        if (
          ctx === null ||
          !Object.hasOwn(ctx, "browserScopeId") ||
          overrides(parse(raw) as object) ||
          deletedTree(ctx.conversationId) !== undefined ||
          deletedTree(ctx.rootConversationId) !== undefined
        ) {
          sock.destroy();
          return;
        }
        try {
          const scope = scopes.get(ctx.conversationId);
          if (ctx.browserScopeId !== (scope?.binding.scopeId ?? null)) {
            sock.destroy();
            return;
          }
          if (scope) scope.deletionRoot = ctx.rootConversationId;
          target = scope ?? shared;
        } catch {
          sock.destroy();
          return;
        }
        context = {
          conversationId: ctx.conversationId,
          rootConversationId: target === shared ? ctx.rootConversationId : ctx.conversationId,
        };
        const viewerContext = context;
        streams.set(sock, {
          id: ctx.conversationId,
          root: ctx.rootConversationId,
          state: target.state,
        });
        opened = true;
        state.viewerOpened();
        if (target !== shared) target.state.viewerOpened();
        viewerChain = target.browser().then(
          (session) => {
            if (!viewerCurrent()) return;
            viewer = new ViewerSession({
              browser: session,
              state: target.state,
              conversationId: viewerContext.conversationId,
              rootConversationId: viewerContext.rootConversationId,
              clock,
              frameMaxBytes: frameCap,
              transport: {
                send: (m) => {
                  if (!viewerCurrent()) return true;
                  // a message above the service limit is dropped, never thrown
                  let dropped = false;
                  const ok = write(sock, m, () => {
                    dropped = true;
                  });
                  return ok || dropped || sock.destroyed;
                },
                sendFrame: (frame) => {
                  if (!viewerCurrent()) return true;
                  // the frame cap keeps it far below the service message limit
                  return sock.write(encodeServiceMessage(frame));
                },
                whenDrained: () => new Promise((r) => sock.once("drain", () => r())),
              },
            });
            // messages that arrived while Chromium was starting were queued on the chain
          },
          () => {
            sock.destroy();
          },
        );
        return;
      }
      if (kind === "request") {
        handled = true;
        // the kernel's conversation-deleted notice: closes the tree's tabs and forgets its state
        // (no browser start, no activity, any control state); the profile is never touched
        const deleted = parseConversationDeleted(raw);
        if (deleted !== null) {
          forgetDeleted(deleted.conversationId)
            .then((closed) => write(sock, { ok: true, closed }))
            .catch((e) => write(sock, fail(e instanceof Error ? e.message : String(e))))
            .finally(() => sock.end());
          return;
        }
        const body = parse(raw);
        // the kernel's roll check: answered from the control state alone (no browser start, no
        // activity), busy while a restart would lose what the person is doing
        if (isRollCheck(body)) {
          const states = [state, ...Array.from(scopes.values(), (scope) => scope.state)];
          const reason = states.some((s) => s.control === "user")
            ? "the person holds control of the browser"
            : states.some((s) =>
                  s.handoffs().some((h) => clock.now() - h.since < HANDOFF_HOLDS_ROLL_MS),
                )
              ? "a handoff to the person is pending"
              : undefined;
          write(sock, reason === undefined ? { busy: false } : { busy: true, reason });
          sock.end();
          return;
        }
        state.requestStarted();
        handleRequest(body, route)
          .catch((e): ToolReply => fail(e instanceof ActionError ? e.message : String(e)))
          .then((reply) => {
            write(sock, reply, () => write(sock, fail(REPLY_TOO_LARGE_MESSAGE), () => undefined));
            sock.end();
            // a restart reply: this process exits once the reply is out
            if (!reply.ok && reply.error === "restart") sock.once("close", () => opts.onSealed?.());
          })
          .catch(() => sock.destroy())
          .finally(() => state.requestEnded());
        return;
      }
      const msg = parse(raw) as ViewerIn | undefined;
      if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;
      if (overrides(msg) || Object.hasOwn(msg, "browserScopeId")) {
        sock.destroy();
        return;
      }
      // the browser this stream opened with; a failed launch leaves no viewer (input is dropped)
      viewerChain = viewerChain
        .then(() => {
          if (viewerCurrent()) return viewer?.handle(msg);
        })
        .catch(() => undefined);
    };

    sock.on("data", (chunk: Buffer) => {
      let msgs: Uint8Array[];
      try {
        msgs = decoder.push(chunk);
      } catch {
        sock.destroy();
        return;
      }
      for (const m of msgs) onMessage(m);
    });
  }

  /**
   * Conversations the kernel's notice deleted, with when: for the restore window their requests
   * are refused and their viewers closed, and a request that was already running when the notice
   * came has the tabs it opened closed when it ends.
   */
  const deleted = new Map<string, number>();

  /** The deleted conversation `id` is (or undefined), forgetting entries past the window. */
  function deletedTree(id: string): string | undefined {
    const now = clock.now();
    for (const [c, at] of deleted) if (now - at > RESTORE_MAX_AGE_MS) deleted.delete(c);
    return deleted.has(id) ? id : undefined;
  }

  /**
   * The kernel's conversation-deleted notice (SDK `parseConversationDeleted`): forgets the
   * conversation and every conversation whose tree root it is, closes their tabs in the running
   * (or launching) browser, and drops them from the session still to restore and from the file
   * (a coming save rewrites it too). Idempotent: a repeat closes nothing. Returns the tabs closed.
   */
  async function forgetDeleted(conversationId: string): Promise<number> {
    if (!deleted.has(conversationId)) deleted.set(conversationId, clock.now());
    for (const [sock, stream] of streams)
      if (stream.id === conversationId || stream.root === conversationId) sock.destroy();
    let privateClosed = 0;
    await scopes.forget((s) => {
      const id = s.binding.conversationId;
      if (id !== conversationId && s.deletionRoot !== conversationId) return false;
      if (!deleted.has(id)) deleted.set(id, clock.now());
      privateClosed += s.live?.countOf(id) ?? 0;
      return true;
    });
    const forgotten = state.forgetTree(conversationId);
    if (loopbackByRoot.has(conversationId)) setLoopback(conversationId, undefined);
    if (saved !== undefined) saved = withoutTree(saved, conversationId);
    sessionFile.dropTree(conversationId);
    const session =
      live ??
      (current === undefined
        ? undefined
        : await within(current, NOTICE_LAUNCH_WAIT_MS).catch(() => undefined));
    if (session === undefined) return privateClosed;
    return privateClosed + (await session.forgetTree(conversationId, forgotten));
  }

  if (existsSync(opts.socketPath)) unlinkSync(opts.socketPath);
  const server: Server = createServer(onConnection);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(opts.socketPath, 0o600);

  return {
    ready,
    state,
    async close() {
      if (closing) return;
      closing = true;
      state.dispose();
      await new Promise<void>((r) => {
        server.close(() => r());
        for (const s of sockets) s.destroy();
      });
      await Promise.all([stopBrowser(), scopes.close()]);
      if (existsSync(opts.socketPath)) {
        try {
          unlinkSync(opts.socketPath);
        } catch {
          // already gone
        }
      }
    },
  };
}

function parseLoopbackPorts(value: unknown): number[] {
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
