// Request routing, handoff/watch bookkeeping, roll-check status, and deleted conversation cleanup.

import type { Socket } from "node:net";
import type { ServiceNetworkRoute } from "@capybara-hq/plugin-sdk";
import { ActionError, BrowserSession, TAKEN_OVER_MESSAGE } from "../actions.js";
import type { PrivateContexts } from "../private-contexts.js";
import {
  BROWSER_CRASHED_MESSAGE,
  CONVERSATION_DELETED_MESSAGE,
  MAX_TABS_PER_CONVERSATION,
  NO_CONVERSATION_MESSAGE,
  type ToolReply,
  type ToolRequest,
} from "../protocol.js";
import { RESTORE_MAX_AGE_MS, type SessionFile } from "../session-file.js";
import type { Clock, DaemonState } from "../state.js";
import type { SharedBrowserManager } from "./browser-lifecycle.js";
import {
  type BrowserTarget,
  failReply,
  HANDOFF_HOLDS_ROLL_MS,
  hasScopeOverrides,
  NOTICE_LAUNCH_WAIT_MS,
  namesConversation,
  type PrivateScope,
  parseLoopbackPorts,
  REQUEST_OPS,
  type ViewerStreamEntry,
} from "./types.js";

export interface DeletionTrackerDeps {
  clock: Clock;
  shared: SharedBrowserManager;
  scopes: PrivateContexts<PrivateScope>;
  streams: Map<Socket, ViewerStreamEntry>;
  sessionFile: SessionFile;
  hasLoopback: (root: string) => boolean;
  clearLoopback: (root: string) => void;
}

export class DeletedConversations {
  /**
   * Conversations the kernel's notice deleted, with when: for the restore window their requests
   * are refused and their viewers closed, and a request that was already running when the notice
   * came has the tabs it opened closed when it ends.
   */
  private readonly deleted = new Map<string, number>();

  constructor(private readonly deps: DeletionTrackerDeps) {}

  /** The deleted conversation `id` is (or undefined), forgetting entries past the window. */
  deletedTree = (id: string): string | undefined => {
    const now = this.deps.clock.now();
    for (const [c, at] of this.deleted) if (now - at > RESTORE_MAX_AGE_MS) this.deleted.delete(c);
    return this.deleted.has(id) ? id : undefined;
  };

  /**
   * The kernel's conversation-deleted notice (SDK `parseConversationDeleted`): forgets the
   * conversation and every conversation whose tree root it is, closes their tabs in the running
   * (or launching) browser, and drops them from the session still to restore and from the file
   * (a coming save rewrites it too). Idempotent: a repeat closes nothing. Returns the tabs closed.
   */
  forgetDeleted = async (conversationId: string): Promise<number> => {
    if (!this.deleted.has(conversationId)) this.deleted.set(conversationId, this.deps.clock.now());
    for (const [sock, stream] of this.deps.streams)
      if (stream.id === conversationId || stream.root === conversationId) sock.destroy();
    let privateClosed = 0;
    await this.deps.scopes.forget((s) => {
      const id = s.binding.conversationId;
      if (id !== conversationId && s.deletionRoot !== conversationId) return false;
      if (!this.deleted.has(id)) this.deleted.set(id, this.deps.clock.now());
      privateClosed += s.live?.countOf(id) ?? 0;
      return true;
    });
    const forgotten = this.deps.shared.state.forgetTree(conversationId);
    if (this.deps.hasLoopback(conversationId)) this.deps.clearLoopback(conversationId);
    this.deps.shared.dropSavedTree(conversationId);
    this.deps.sessionFile.dropTree(conversationId);
    const session = await this.deps.shared.waitForSession(NOTICE_LAUNCH_WAIT_MS);
    if (session === undefined) return privateClosed;
    return privateClosed + (await session.forgetTree(conversationId, forgotten));
  };
}

export function rollCheckReply(
  sharedState: DaemonState,
  privateScopes: Iterable<PrivateScope>,
  clock: Clock,
): { busy: false } | { busy: true; reason: string } {
  const states = [sharedState, ...Array.from(privateScopes, (scope) => scope.state)];
  if (states.some((s) => s.control === "user")) {
    return { busy: true, reason: "the person holds control of the browser" };
  }
  const pendingHandoff = states.some((s) =>
    s.handoffs().some((h) => clock.now() - h.since < HANDOFF_HOLDS_ROLL_MS),
  );
  if (pendingHandoff) {
    return { busy: true, reason: "a handoff to the person is pending" };
  }
  return { busy: false };
}

/**
 * Handoff bookkeeping from the plugin server, for the request's conversation: not agent input,
 * so allowed during a takeover. Never opens a tab.
 */
async function handoffOp(
  { state, browserFor }: BrowserTarget,
  req: Extract<ToolRequest, { op: "handoff_notice" | "handoff_clear" }>,
): Promise<ToolReply> {
  if (typeof req.callId !== "string" || req.callId === "")
    return failReply("The handoff needs a callId.");
  const conv = req.conversationId;
  if (req.op === "handoff_notice") {
    if (typeof req.message !== "string") return failReply("The handoff notice needs a message.");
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
  { state, browserFor, live }: BrowserTarget,
  req: Extract<ToolRequest, { op: "watch_start" | "watch_poll" | "watch_end" }>,
): Promise<ToolReply> {
  if (typeof req.watchId !== "string" || req.watchId === "")
    return failReply("The watch needs a watchId.");
  if (req.op === "watch_poll") {
    return {
      ok: true,
      watch: live === undefined ? { state: "unknown" } : live.watchPoll(req),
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

function requestErrorMessage(isPrivate: boolean, e: unknown): string {
  if (isPrivate) return "Private browser request failed.";
  return e instanceof ActionError ? e.message : String(e);
}

function validateRoute(
  raw: object,
  body: ToolRequest,
  route: ServiceNetworkRoute | undefined,
  scope: PrivateScope | undefined,
): boolean {
  if (hasScopeOverrides(raw) || Object.hasOwn(raw, "browserScopeId")) return false;
  if (route?.scopeId !== scope?.binding.scopeId) return false;
  if (route && route.conversationId !== body.conversationId) return false;
  return true;
}

export interface RequestHandlerDeps {
  shared: SharedBrowserManager;
  scopes: PrivateContexts<PrivateScope>;
  deletions: DeletedConversations;
  setLoopback: (root: string, ports: number[]) => void;
}

export class RequestHandler {
  constructor(private readonly deps: RequestHandlerDeps) {}

  handleRequest = async (raw: unknown, route?: ServiceNetworkRoute): Promise<ToolReply> => {
    if (
      typeof raw !== "object" ||
      raw === null ||
      !REQUEST_OPS.has(String((raw as { op?: unknown }).op))
    ) {
      return failReply("Unknown browser request.");
    }
    // no compatibility with a plugin server that does not name the conversation (pre-0.1.0)
    if (!namesConversation(raw)) return failReply(NO_CONVERSATION_MESSAGE);
    const body = raw as ToolRequest;
    const scope = this.deps.scopes.get(body.conversationId);
    if (!validateRoute(raw, body, route, scope)) {
      return failReply("Invalid browser conversation route.");
    }
    const target: BrowserTarget = scope ?? this.deps.shared;
    const req = scope ? { ...body, rootConversationId: body.conversationId } : body;
    return this.executeScopedRequest(req, target, scope);
  };

  private async executeScopedRequest(
    req: ToolRequest,
    target: BrowserTarget,
    scope: PrivateScope | undefined,
  ): Promise<ToolReply> {
    const { state } = target;
    const root = req.rootConversationId;
    const conv = req.conversationId;
    const deletedIn = () =>
      this.deps.deletions.deletedTree(conv) ??
      this.deps.deletions.deletedTree(root) ??
      (scope?.deletionRoot === undefined
        ? undefined
        : this.deps.deletions.deletedTree(scope.deletionRoot));
    if (deletedIn() !== undefined) return failReply(CONVERSATION_DELETED_MESSAGE);

    const loopbackError = this.applyLoopbackPorts(scope, root, req.loopbackPorts);
    if (loopbackError !== undefined) return loopbackError;

    // in use from arrival to reply (queued requests and wait included): adopt is refused meanwhile
    if (scope) state.requestStarted();
    state.requestArrived(conv, req.rootConversationId);
    let reply: ToolReply;
    try {
      reply = await this.conversationRequest(req, target);
    } catch (e) {
      reply = failReply(requestErrorMessage(scope !== undefined, e));
    } finally {
      state.requestFinished(conv);
      if (scope) state.requestEnded();
      // deleted while the request ran: a tab it opened after the notice closes now
      const tree = deletedIn();
      if (tree !== undefined) void this.deps.deletions.forgetDeleted(tree).catch(() => undefined);
    }
    // the conversation's own tab count after the request (the result's last line)
    if (scope && this.deps.scopes.get(conv) !== scope) return failReply("Browser scope changed.");
    return {
      ...reply,
      tabs: { open: target.live?.countOf(conv) ?? 0, max: MAX_TABS_PER_CONVERSATION },
    };
  }

  private applyLoopbackPorts(
    scope: PrivateScope | undefined,
    root: string,
    rawPorts: unknown,
  ): ToolReply | undefined {
    const update = (ports: number[]) => {
      if (scope) scope.updatePorts(ports);
      else this.deps.setLoopback(root, ports);
    };
    try {
      update(parseLoopbackPorts(rawPorts));
      return undefined;
    } catch (e) {
      update([]);
      return failReply(e instanceof Error ? e.message : String(e));
    }
  }

  private async conversationRequest(req: ToolRequest, target: BrowserTarget): Promise<ToolReply> {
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
    if (!reply.ok && this.deps.shared.hasCrashed(session))
      reply = { ...failReply(BROWSER_CRASHED_MESSAGE), blockedHosts: reply.blockedHosts };
    if (reply.ok) {
      const since = state.takeHandbackNote(req.conversationId);
      if (since !== undefined) reply.userControlledSince = since;
    }
    return reply;
  }
}
