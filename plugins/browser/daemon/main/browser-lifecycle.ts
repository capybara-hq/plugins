// Shared Chromium browser lifecycle: lazy launch, crash recovery, session/cookie restore,
// install progress / launch failure diagnosis, and graceful-or-killed shutdown.

import type { Socket } from "node:net";
import type { BrowserContext } from "playwright-core";
import { BrowserSession, type LostTab, proxyRefusal } from "../actions.js";
import {
  BrowserInstalledError,
  browserProcessId,
  browserRevision,
  HEADLESS_SHELL_NOTE,
  killChromium,
  type LaunchHooks,
  type LaunchPlan,
  playwrightDownloadHosts,
  processAlive,
  shippedRevisionNote,
} from "../chromium.js";
import { restoreCookies, saveCookies } from "../cookie-file.js";
import { downloadedBytes, installingMessage } from "../install-progress.js";
import { BROWSER_RESTARTED_NOTE, DOWNLOAD_BLOCKED_PREFIX, type ToolReply } from "../protocol.js";
import {
  type SavedSession,
  SESSION_FILE_VERSION,
  type SessionFile,
  withoutTree,
} from "../session-file.js";
import type { Clock, DaemonState } from "../state.js";
import {
  BROWSER_CLOSE_GRACE_MS,
  type BrowserTarget,
  COOKIE_SAVE_MS,
  type DaemonOptions,
  downloadMaxBytes,
  failReply,
  INSTALL_ANSWER_MS,
  PROCESS_POLL_MS,
  SERVICE_WORKSPACE_ENV,
  type ViewerStreamEntry,
  within,
} from "./types.js";

export interface SharedBrowserDeps {
  opts: DaemonOptions;
  plan: LaunchPlan;
  clock: Clock;
  state: DaemonState;
  sessionFile: SessionFile;
  initialSaved: SavedSession | undefined;
  launch: (plan: LaunchPlan, hooks?: LaunchHooks) => Promise<BrowserContext>;
  streams: Map<Socket, ViewerStreamEntry>;
  loopbackPorts: (root: string) => ReadonlySet<number> | undefined;
  canShare: (owner: string | undefined) => boolean;
}

interface RunningBrowser {
  launch: Promise<BrowserSession>;
  pid: number | undefined;
  ctx: BrowserContext;
}

interface SessionAttachState {
  gone: boolean;
  pid: number | undefined;
  session: BrowserSession | undefined;
  unlisten: (() => void)[];
}

export class SharedBrowserManager implements BrowserTarget {
  readonly state: DaemonState;
  private readonly opts: DaemonOptions;
  private readonly plan: LaunchPlan;
  private readonly clock: Clock;
  private readonly sessionFile: SessionFile;
  private readonly launchFn: (plan: LaunchPlan, hooks?: LaunchHooks) => Promise<BrowserContext>;
  private readonly streams: Map<Socket, ViewerStreamEntry>;
  private readonly loopbackPorts: (root: string) => ReadonlySet<number> | undefined;
  private readonly canShare: (owner: string | undefined) => boolean;
  private readonly closeGraceMs: number;
  private readonly launchHooks: LaunchHooks;

  private closing = false;
  /** The session to restore at the first launch (a deleted conversation's part dropped). */
  private saved: SavedSession | undefined;
  /** The running browser session, once its launch finished (the tab counts read it). */
  private liveSession: BrowserSession | undefined;
  /** The browser download's size, once the installing launch reports it. */
  private downloadTotal: number | undefined;
  private current: Promise<BrowserSession> | undefined;
  /**
   * The process id of the browser `current` launched, asked right after its launch (stop
   * kills it); dropped when that browser closes or its launch fails.
   */
  private running: RunningBrowser | undefined;
  private restored = false;
  /** The conversations to tell, after the next restore, that a crash reopened their tabs. */
  private crashNotes = new Set<string>();
  /** Sessions whose browser crashed: a request that ran on one answers BROWSER_CRASHED_MESSAGE. */
  private readonly crashed = new WeakSet<BrowserSession>();

  constructor(deps: SharedBrowserDeps) {
    this.opts = deps.opts;
    this.plan = deps.plan;
    this.clock = deps.clock;
    this.state = deps.state;
    this.sessionFile = deps.sessionFile;
    this.saved = deps.initialSaved;
    this.launchFn = deps.launch;
    this.streams = deps.streams;
    this.loopbackPorts = deps.loopbackPorts;
    this.canShare = deps.canShare;
    this.closeGraceMs = deps.opts.browserCloseGraceMs ?? BROWSER_CLOSE_GRACE_MS;
    this.launchHooks = {
      onDownloadTotal: (bytes) => {
        this.downloadTotal = bytes;
      },
    };
  }

  get live(): BrowserSession | undefined {
    return this.liveSession;
  }

  markClosing(): void {
    this.closing = true;
  }

  hasCrashed(session: BrowserSession): boolean {
    return this.crashed.has(session);
  }

  dropSavedTree(conversationId: string): void {
    if (this.saved !== undefined) this.saved = withoutTree(this.saved, conversationId);
  }

  async waitForSession(ms: number): Promise<BrowserSession | undefined> {
    if (this.liveSession !== undefined) return this.liveSession;
    if (this.current === undefined) return undefined;
    return within(this.clock, this.current, ms).catch(() => undefined);
  }

  /**
   * The running browser, launched on first use. A failed launch is not kept: the next caller
   * launches again (a download the network refused may be allowed by then).
   */
  browser = (): Promise<BrowserSession> => {
    if (this.current !== undefined) return this.current;
    if (this.closing) return Promise.reject(new Error("The browser daemon is stopping."));
    const starting: Promise<BrowserSession> = this.launchFn(this.plan, this.launchHooks).then(
      async (ctx) => this.setupLaunchedContext(starting, ctx),
    );
    this.current = starting;
    starting.catch(() => {
      if (this.current === starting) this.current = undefined;
      this.liveSession = undefined;
      if (this.running?.launch === starting) this.running = undefined;
    });
    return starting;
  };

  /**
   * The browser for a request, or the reply to give instead: a launch's failure, or `installing`
   * while this process installs the browser into the provider's unsealed install directory and
   * that has not finished within {@link INSTALL_ANSWER_MS} (never a request left waiting on a
   * download of minutes; the plugin retries).
   */
  browserFor = async (): Promise<BrowserSession | ToolReply> => {
    const starting = this.browser();
    if (this.plan.install?.sealed !== false) {
      try {
        return await starting;
      } catch (e) {
        return this.launchFailure(e);
      }
    }
    const settled = await within(
      this.clock,
      starting.then(
        (session) => ({ session }),
        (error: unknown) => ({ error }),
      ),
      this.opts.installAnswerMs ?? INSTALL_ANSWER_MS,
    );
    if (settled === undefined) return this.installingReply();
    if ("error" in settled) return this.launchFailure(settled.error);
    return settled.session;
  };

  /**
   * Closes Chromium; one that has not closed within the grace is killed, and the stop waits at
   * most one more grace for that. A launch still running after the grace (an install included)
   * is abandoned: it closes in the background when it finishes, and in the service the process
   * exit ends it (an unfinished install has no marker, so the next start installs again).
   */
  async stop(): Promise<void> {
    const starting = this.current;
    if (starting === undefined) return;
    // read before the close: the browser's close event drops `running`
    const r = this.running?.launch === starting ? this.running : undefined;
    const pid = r?.pid;
    // first, and outside the close grace: the service's SIGKILL can land in the middle of
    // Chromium's own write
    if (r !== undefined)
      await within(this.clock, saveCookies(r.ctx, this.opts.stateDir), COOKIE_SAVE_MS);
    await this.closeOrKill(
      starting.then(
        async (session) => {
          await session.close();
          // Playwright may report the close before the process is done flushing the profile
          // (cookies): a restart on the same profile must not start before the process is gone
          if (pid !== undefined) await this.processGone(pid);
        },
        () => undefined,
      ),
      () => pid,
    );
  }

  private async setupLaunchedContext(
    starting: Promise<BrowserSession>,
    ctx: BrowserContext,
  ): Promise<BrowserSession> {
    let pid: number | undefined;
    let failed = false;
    try {
      return await this.sessionOn(
        starting,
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
      await this.closeOrKill(ctx.close(), () => pid);
      throw e;
    }
  }

  /** The session on a launched browser: process id, close watch, tabs restored, saves. */
  private async sessionOn(
    starting: Promise<BrowserSession>,
    ctx: BrowserContext,
    setPid: (pid: number | undefined) => void,
    failed: () => boolean,
  ): Promise<BrowserSession> {
    // before the process id lookup: a Chromium that exits during it is still reported
    const attach: SessionAttachState = {
      gone: false,
      pid: undefined,
      session: undefined,
      unlisten: [],
    };
    ctx.on("close", () => this.onContextClosed(starting, attach, failed));

    attach.pid = await within(this.clock, browserProcessId(ctx), BROWSER_CLOSE_GRACE_MS);
    setPid(attach.pid);
    if (!attach.gone) this.running = { launch: starting, pid: attach.pid, ctx };

    const session = this.createSession(ctx);
    attach.session = session;
    await session.ready;

    // hand back restores each conversation's viewport ahead of every conversation's next request
    // (the listener runs inside the hand back, before any request can pass the control check)
    attach.unlisten.push(
      this.state.onChange(() => {
        if (this.state.control === "agent") void session.setProfile().catch(() => undefined);
      }),
    );
    this.addLaunchNotes(session);
    const reopened = await this.restoreInitialData(ctx, session);
    if (!this.closing && !attach.gone) {
      const save = () => this.sessionFile.save(session, this.state);
      attach.unlisten.push(session.on(save), this.state.onChange(save));
      // the reopened tabs are the session now (the crash's last saves had none of them)
      if (reopened) save();
    }
    if (!failed() && !attach.gone) this.liveSession = session;
    return session;
  }

  private onContextClosed(
    starting: Promise<BrowserSession>,
    attach: SessionAttachState,
    failed: () => boolean,
  ): void {
    attach.gone = true;
    if (this.running?.launch === starting) this.running = undefined;
    if (this.closing || failed()) return;
    // Chromium went away on its own (a crash): the daemon stays and launches it again on the
    // next use; a launch still setting up fails on its own and is retried the same way
    if (this.current === starting) this.current = undefined;
    for (const off of attach.unlisten.splice(0)) off();
    if (attach.session !== undefined) {
      this.crashed.add(attach.session);
      if (this.liveSession === attach.session) this.liveSession = undefined;
      this.reopenAfterCrash(attach.session, attach.session.lostTabs());
    }
    // the crashed browser's leftover processes (its group) go with it
    if (attach.pid !== undefined) killChromium(attach.pid);
    // each viewer shows the crashed session: the panel reconnects to the next one
    for (const [s, stream] of this.streams) if (stream.state === this.state) s.destroy();
    this.opts.onBrowserGone?.();
  }

  private createSession(ctx: BrowserContext): BrowserSession {
    const workspace = this.opts.env[SERVICE_WORKSPACE_ENV];
    return new BrowserSession(ctx, {
      canShare: this.canShare,
      proxy: this.plan.proxy,
      clock: this.clock,
      usage: this.state,
      // a pending long wait's watch is its conversation's park
      parks: this.state,
      singleProcess: this.plan.build === "chromium-headless-shell",
      loopbackPorts: this.loopbackPorts,
      workspace: workspace === undefined || workspace === "" ? undefined : workspace,
      downloadsTmp: this.plan.downloadsTmp,
      downloadMaxBytes: downloadMaxBytes(this.opts.env),
      ...(this.opts.downloadWaitMs === undefined
        ? {}
        : { downloadWaitMs: this.opts.downloadWaitMs }),
      ...(this.opts.navigationTimeoutMs === undefined
        ? {}
        : { navigationTimeoutMs: this.opts.navigationTimeoutMs }),
    });
  }

  private addLaunchNotes(session: BrowserSession): void {
    // a shipped browser of another revision runs: the next tool result says so
    if (this.plan.shippedDir !== undefined)
      session.note(shippedRevisionNote(this.plan.shippedDir, browserRevision(this.plan.build)));
    // macOS on an older capybara-device: the headless shell runs; the next tool result says how
    // to get the full browser
    if (this.plan.build === "chromium-headless-shell" && this.opts.browsersPath === undefined)
      session.note(HEADLESS_SHELL_NOTE);
  }

  private async restoreInitialData(ctx: BrowserContext, session: BrowserSession): Promise<boolean> {
    // A launch that finishes after a stop only gets closed (stop): no tabs restored and
    // no saves, which would write back the session file an idle stop just forgot.
    if (!this.closing) await restoreCookies(ctx, this.opts.stateDir);
    if (this.restored || this.closing) return false;
    this.restored = true;
    if (this.saved !== undefined) await this.sessionFile.restoreTabs(session, this.saved);
    // the tabs a crash closed are open again: their conversations' next replies say so
    const reopened = this.crashNotes.size > 0;
    for (const conv of this.crashNotes) session.noteTo(conv, BROWSER_RESTARTED_NOTE);
    this.crashNotes = new Set();
    return reopened;
  }

  /**
   * Keeps the tabs a crash closed for the next launch to reopen, each for its owner, the active
   * ones active again (the session file's shape; the crash's own saves already dropped them).
   */
  private reopenAfterCrash(session: BrowserSession, lost: LostTab[]): void {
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
    this.saved = {
      version: SESSION_FILE_VERSION,
      savedAt: this.clock.now(),
      tabs: lost.map((t) => ({ url: t.url, owner: t.owner, root: t.root })),
      conversations,
    };
    this.restored = false;
    this.crashNotes = new Set(lost.map((t) => t.owner));
  }

  /**
   * Waits for a closing browser at most the grace, then kills it by its process id (when known)
   * and waits at most one more grace: neither a stop nor a failed launch hangs on Chromium.
   */
  private async closeOrKill(
    closingBrowser: Promise<unknown>,
    pid: () => number | undefined,
  ): Promise<void> {
    const done = closingBrowser.then(
      () => true,
      () => true,
    );
    if ((await within(this.clock, done, this.closeGraceMs)) === true) return;
    const id = pid();
    if (id === undefined) return;
    killChromium(id);
    // Playwright sees the process exit and finishes the close; a process that does not die
    // (D state) is left to the service's exit, where Playwright kills its group
    await within(this.clock, done, this.closeGraceMs);
  }

  private installingReply(): ToolReply {
    const tmp = this.opts.env.TMPDIR;
    const downloaded = tmp === undefined || tmp === "" ? undefined : downloadedBytes(tmp);
    return {
      ok: false,
      error: "installing",
      message: installingMessage({
        ...(downloaded === undefined ? {} : { downloaded }),
        ...(this.downloadTotal === undefined ? {} : { total: this.downloadTotal }),
      }),
      blockedHosts: [],
    };
  }

  /** The failure reply of a launch that failed, with the download hosts the proxy refuses. */
  private async launchFailure(e: unknown): Promise<ToolReply> {
    // installed and sealed: this process may not run it; the plugin starts the service again
    if (e instanceof BrowserInstalledError)
      return { ok: false, error: "restart", message: e.message, blockedHosts: [] };
    // no read-only place for the browser: no download would help
    if (this.plan.unavailable !== undefined) return failReply(this.plan.unavailable);
    const cause = e instanceof Error ? e.message.split("\n")[0] : String(e);
    const proxy = this.plan.proxy;
    const refused =
      proxy === undefined
        ? []
        : (
            await Promise.all(
              playwrightDownloadHosts(this.opts.env).map(async (host) => {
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
    return failReply(
      `The browser could not start in the device: ${cause}. The next browser call tries again.`,
    );
  }

  /** Resolves once no process has the id (polled: the process is Playwright's child, not ours to await). */
  private async processGone(pid: number): Promise<void> {
    while (processAlive(pid))
      await new Promise<void>((r) => this.clock.schedule(r, PROCESS_POLL_MS));
  }
}
