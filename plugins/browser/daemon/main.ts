// The browser daemon (spec §5): a device service listening on its unix socket. A request
// connection carries one tool request of one conversation and gets one reply; a stream connection
// is one viewer, whose first stream message is the kernel's viewer context. Takeover is decided
// here, for every conversation of the device at once (§9, §10).

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { TAKEN_OVER_MESSAGE } from "./actions.js";
import { BrowserInstalledError, chromiumLaunchPlan, launchChromium } from "./chromium.js";
import { SharedBrowserManager } from "./main/browser-lifecycle.js";
import { attachConnection } from "./main/connection.js";
import { createPrivateScope } from "./main/private-scope.js";
import { DeletedConversations, RequestHandler } from "./main/requests.js";
import {
  type Daemon,
  type DaemonOptions,
  frameMaxBytes,
  type PrivateScope,
  SEALED_EXIT_GRACE_MS,
  type ViewerStreamEntry,
} from "./main/types.js";
import { PrivateContexts } from "./private-contexts.js";
import { type SavedSession, SessionFile } from "./session-file.js";
import { type Clock, DaemonState, systemClock } from "./state.js";

export {
  BROWSER_CLOSE_GRACE_MS,
  type Daemon,
  type DaemonOptions,
  downloadMaxBytes,
  frameMaxBytes,
  HANDOFF_HOLDS_ROLL_MS,
  INSTALL_ANSWER_MS,
  SEALED_EXIT_GRACE_MS,
  SERVICE_WORKSPACE_ENV,
} from "./main/types.js";
export { TAKEN_OVER_MESSAGE };

async function listenUnixSocket(server: Server, socketPath: string): Promise<void> {
  if (existsSync(socketPath)) unlinkSync(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(socketPath, 0o600);
}

function unlinkQuietly(socketPath: string): void {
  if (!existsSync(socketPath)) return;
  try {
    unlinkSync(socketPath);
  } catch {
    // already gone
  }
}

function updateLoopbackPorts(
  loopbackByRoot: Map<string, ReadonlySet<number>>,
  root: string,
  ports: number[],
  notify: (root: string) => void,
): void {
  const previous = loopbackByRoot.get(root);
  const next = new Set(ports);
  if (next.size === 0) loopbackByRoot.delete(root);
  else loopbackByRoot.set(root, next);
  if ((previous?.size ?? 0) !== next.size || [...next].some((port) => !previous?.has(port))) {
    notify(root);
  }
}

function disconnectConversationStreams(
  streams: Map<Socket, ViewerStreamEntry>,
  conversationId: string,
): void {
  for (const [sock, stream] of streams) if (stream.id === conversationId) sock.destroy();
}

function createSharedDaemonState(
  opts: DaemonOptions,
  clock: Clock,
  sessionFile: SessionFile,
  initialSaved: SavedSession | undefined,
  onConversationIdle: (conversationId: string) => void,
): DaemonState {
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
    onConversationIdle,
  });
  // A daemon restarted moments ago (a network change restarts the service) gets its pending
  // handoffs and parks back: the person's questions are still open in their conversations.
  if (initialSaved !== undefined) sessionFile.restoreState(state, initialSaved);
  return state;
}

function scheduleSealedExit(
  ready: Promise<void>,
  clock: Clock,
  onSealed: (() => void) | undefined,
): void {
  ready.catch((e: unknown) => {
    // the start installed and sealed the browser: exit once the requests waiting on it answered
    // (each restart reply ends the process as well), or soon when none was waiting
    if (e instanceof BrowserInstalledError)
      clock.schedule(() => onSealed?.(), SEALED_EXIT_GRACE_MS);
  });
}

async function closeDaemonResources(
  server: Server,
  sockets: Set<Socket>,
  shared: SharedBrowserManager,
  scopes: PrivateContexts<PrivateScope>,
  socketPath: string,
): Promise<void> {
  shared.markClosing();
  shared.state.dispose();
  await new Promise<void>((r) => {
    server.close(() => r());
    for (const s of sockets) s.destroy();
  });
  await Promise.all([shared.stop(), scopes.close()]);
  unlinkQuietly(socketPath);
}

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

  const sessionFile = new SessionFile(opts.stateDir, clock);
  const initialSaved = sessionFile.read();
  // Only the current request can supply grants. Restored tabs start with none.
  const loopbackByRoot = new Map<string, ReadonlySet<number>>();
  /** The viewer streams (a crash ends them: each viewer is bound to its browser's session). */
  const streams = new Map<Socket, ViewerStreamEntry>();
  const sockets = new Set<Socket>();

  let shared!: SharedBrowserManager;
  const disconnect = (id: string) => disconnectConversationStreams(streams, id);
  const setLoopback = (root: string, ports: number[]) =>
    updateLoopbackPorts(loopbackByRoot, root, ports, (r) => shared.live?.loopbackPortsChanged(r));

  const state = createSharedDaemonState(
    opts,
    clock,
    sessionFile,
    initialSaved,
    (conversationId) => {
      void shared.live?.closeConversation(conversationId);
    },
  );

  const launch = opts.launch ?? launchChromium;
  const scopes: PrivateContexts<PrivateScope> = new PrivateContexts(
    clock,
    (binding) =>
      createPrivateScope(binding, {
        plan,
        clock,
        launch,
        navigationTimeoutMs: opts.navigationTimeoutMs,
        sharedState: state,
        disconnect,
        forgetBinding: (b) => {
          void scopes.forget((s) => s.binding === b).catch(() => undefined);
        },
      }),
    disconnect,
  );

  shared = new SharedBrowserManager({
    opts,
    plan,
    clock,
    state,
    sessionFile,
    initialSaved,
    launch,
    streams,
    loopbackPorts: (root) => loopbackByRoot.get(root),
    canShare: (owner) => owner === undefined || scopes.isShared(owner),
  });

  const ready = shared.browser().then(() => undefined);
  scheduleSealedExit(ready, clock, opts.onSealed);

  const deletions = new DeletedConversations({
    clock,
    shared,
    scopes,
    streams,
    sessionFile,
    hasLoopback: (root) => loopbackByRoot.has(root),
    clearLoopback: (root) => setLoopback(root, []),
  });

  const requests = new RequestHandler({ shared, scopes, deletions, setLoopback });
  const server = createServer((sock) =>
    attachConnection(sock, {
      clock,
      frameCap,
      shared,
      scopes,
      sockets,
      streams,
      deletions,
      requests,
      onSealed: opts.onSealed,
    }),
  );
  await listenUnixSocket(server, opts.socketPath);

  let closing = false;
  return {
    ready,
    state,
    async close() {
      if (closing) return;
      closing = true;
      await closeDaemonResources(server, sockets, shared, scopes, opts.socketPath);
    },
  };
}
