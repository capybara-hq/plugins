// The plugin server's side of a browser tool call (browser use spec §7, §9): the owner check, the
// service start, one request to the daemon, the refused hosts reported to the kernel, and the
// reply turned into a tool result or an actionable ToolError.
import {
  type DeviceAccessCtx,
  type DeviceServiceSpec,
  type ServiceBlockedHost,
  type ToolCallContext,
  ToolError,
  type ToolResult,
} from "@capybara-hq/plugin-sdk";
import {
  type BlockedHost,
  DOWNLOAD_BLOCKED_PREFIX,
  dialogLine,
  type SiteAccessGrant,
  type TabCount,
  type ToolErrorCode,
  type ToolOp,
  type ToolReply,
  type ToolRequest,
} from "../daemon/protocol.js";
import { NOT_OWNER_MESSAGE } from "./messages.js";
import { SITE_ACTION_TEXT, siteActionOf, validSiteChallenge } from "./site-access.js";

export { NOT_OWNER_MESSAGE };

/**
 * A browser tool other than wait / handoff while the person controls the browser. Defined here,
 * not in messages.ts, so the tool-design check reads it where the tab count line is appended.
 */
export const TAKEN_OVER_MESSAGE =
  "The user is controlling the browser; call browser_wait or browser_handoff.";

/** A service start (ensureService) that failed for a reason the kernel gave no text for. */
export const START_FAILED_MESSAGE =
  "The browser could not start in the device; retry, and ask the user to check the device if it keeps failing.";

/** The service name, declared in `permissions.deviceAccess.services`. */
export const SERVICE = "browser";

/** What a tool handler needs: the kernel's device access and the daemon's service spec. */
export interface BrowserDeps {
  deviceAccess: Pick<
    DeviceAccessCtx,
    | "ensureService"
    | "request"
    | "reportBlockedHosts"
    | "loopbackPorts"
    | "requestSiteAccess"
    | "siteGrants"
  >;
  /** The daemon's service spec (its files are read once per extension instance). */
  serviceSpec: () => Promise<DeviceServiceSpec>;
  /** Where the cause of an unrecognised failure goes (never to the model). */
  log?: { warn(msg: string, meta?: Record<string, unknown>): void };
  /**
   * How long one tool call keeps asking while the daemon answers `installing`, and its first
   * pause (default {@link INSTALL_WAIT_MS} and {@link INSTALL_PAUSE_FIRST_MS}).
   */
  installWait?: { maxMs: number; firstPauseMs: number };
}

/**
 * How long one tool call keeps asking a daemon that is installing the browser (it answers at
 * once with the download's progress) before it passes that answer on: a short install finishes
 * inside the call, a long one tells the model how far it got instead of a service timeout.
 */
export const INSTALL_WAIT_MS = 30_000;

/** The first pause between those asks; they double up to {@link INSTALL_PAUSE_MAX_MS}. */
export const INSTALL_PAUSE_FIRST_MS = 500;
const INSTALL_PAUSE_MAX_MS = 4_000;

/**
 * What the model is told when the daemon still restarts after a fresh browser install (its start
 * and request kept racing the old process's exit).
 */
export const RESTARTING_MESSAGE =
  "The browser was just installed in the device and its service is restarting; call the tool again.";

/** How many times one tool call starts the service again after a fresh browser install. */
export const RESTART_ATTEMPTS = 3;

/**
 * How long one tool call waits, after a `restart` reply, for the old daemon process to exit and
 * a new one to answer (the old one closes Playwright and its socket first).
 */
export const RESTART_WAIT_MS = 30_000;

/** The pauses between the checks of that wait: they grow from the first to the last. */
const RESTART_PAUSE_FIRST_MS = 100;
const RESTART_PAUSE_MAX_MS = 1_000;

/**
 * Abortable pause within one call: resolves after `ms` or when the signal aborts. Extensions may
 * not use setTimeout (plugin-timer rule), so `AbortSignal.timeout` does the timing; both listeners
 * are removed at the end.
 */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = AbortSignal.timeout(ms);
    const done = () => {
      signal.removeEventListener("abort", done);
      timer.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    timer.addEventListener("abort", done, { once: true });
  });

/** The longest a daemon request may take, beyond an action's own wait. */
export const REQUEST_TIMEOUT_MS = 90_000;

/**
 * Every browser tool's time limit (`ToolSpec.timeoutMs`, instead of the deployment's
 * `tools.timeoutMs`): any tool may be a conversation's first, which first starts the device and
 * the service (instance resume or create, the service files, a Chromium download of about 200 MB)
 * and then makes one daemon request of up to {@link REQUEST_TIMEOUT_MS}.
 */
export const TOOL_TIMEOUT_MS = 300_000;

/** What a result says in place of the page line when the conversation owns no tab yet. */
export const NO_TAB_MESSAGE = "This conversation has no browser tab yet.";

/**
 * The fact line every result of a request the daemon answered ends with (ok or error): the
 * calling conversation's own tab count after the request and the per-conversation cap. Neutral:
 * it states the count, it asks for nothing.
 */
export function tabsLine(tabs: TabCount): string {
  return `Tabs open in this conversation: ${tabs.open} of ${tabs.max}.`;
}

/** The reply's tab count when it is well formed, else undefined (no line). */
export function tabCountOf(reply: ToolReply): TabCount | undefined {
  const t = reply.tabs as Partial<TabCount> | undefined;
  if (typeof t !== "object" || t === null) return undefined;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  return ok(t.open) && ok(t.max) ? { open: t.open, max: t.max } : undefined;
}

/** A successful daemon reply. */
export type OkReply = Extract<ToolReply, { ok: true }>;

/** Refuses a call whose trigger account is not the conversation's owner (spec §3 goal 2). */
export function assertOwner(call: ToolCallContext): void {
  if (call.ownerAccountId === undefined || call.accountId !== call.ownerAccountId)
    throw new ToolError(NOT_OWNER_MESSAGE);
}

/** The kernel's refusal codes (`DeviceAccessError`), matched by shape across SDK copies. */
function deviceAccessCode(e: unknown): string | undefined {
  if (!(e instanceof Error) || e.name !== "DeviceAccessError") return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** The `DeviceAccessError` code of `e`, if it is one (any SDK copy). */
export function deviceAccessErrorCode(e: unknown): string | undefined {
  return deviceAccessCode(e);
}

/** Actionable text for a `DeviceAccessError` code; other errors pass through unchanged. */
export function deviceAccessToolError(e: unknown): unknown {
  switch (deviceAccessCode(e)) {
    case "no_device":
      return new ToolError(
        "This conversation has no device; ask the user to pick a device for the conversation first.",
      );
    case "provider_unavailable":
      return new ToolError(
        "The conversation's device is unavailable (its provider is not loaded or not on in this org); ask the user to check the device.",
      );
    case "capability_missing":
      return new ToolError(
        "The conversation's device cannot run the browser (its provider has no device services); ask the user to pick a device on a provider that supports them.",
      );
    case "not_owner":
      return new ToolError(NOT_OWNER_MESSAGE);
    case "service_not_declared":
      return new ToolError(
        "The browser plugin's manifest does not declare its device service; ask an admin to check the installed browser plugin version.",
      );
    default:
      return e;
  }
}

/**
 * Actionable text for a daemon error reply (the daemon's own message plus the next step), then
 * `tail` (the tab count line, or nothing).
 */
function daemonToolError(code: ToolErrorCode, message: string, tail: string): ToolError {
  switch (code) {
    case "taken_over":
      return new ToolError(TAKEN_OVER_MESSAGE + tail);
    case "dialog_open":
      // the daemon's message names the dialog and how to answer it with browser_dialog
      return new ToolError(`${message} Then call this tool again if it is still needed.${tail}`);
    case "site_access":
      return new ToolError(`${message} Use browser_snapshot to check the active page.${tail}`);
    case "no_such_ref":
      return new ToolError(`${message} Call browser_snapshot for the current element refs.${tail}`);
    case "timeout":
      return new ToolError(
        `${message} Check the page with browser_snapshot, then retry or call browser_wait.${tail}`,
      );
    case "network_unavailable":
      // the device's network, not the address: other addresses fail the same way meanwhile
      return new ToolError(
        `${message} Retry after a while; if it keeps failing, ask the user to check the device's network.`,
      );
    case "unreachable":
      // the daemon's message names the host and what the device's network answered for it
      return new ToolError(`${message} Check the address before retrying.${tail}`);
    case "blocked":
      // the browser's own download was refused: allowing it is the only way on
      if (message.startsWith(DOWNLOAD_BLOCKED_PREFIX))
        return new ToolError(
          `${message} Ask the user to allow these hosts so the browser can be installed, then retry.${tail}`,
        );
      // the one next step after a refused host, whatever refused it (the daemon's messages give
      // none): the kernel raises the network ask from the reported hosts when the device's own
      // list can take them (and reruns once allowed), and its network note says which
      return new ToolError(
        `${message} The network note says whether the host can be allowed from this conversation; if it is not allowed, use another site.${tail}`,
      );
    default:
      return new ToolError(
        `${message} Check the page with browser_snapshot before retrying.${tail}`,
      );
  }
}

/** Parses the daemon's reply; a malformed one is a failure the model can retry. */
function parseReply(bytes: Uint8Array): ToolReply {
  let reply: unknown;
  try {
    reply = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    reply = undefined;
  }
  const r = reply as Partial<ToolReply> | undefined;
  if (typeof r !== "object" || r === null || typeof r.ok !== "boolean")
    throw new ToolError(
      "The browser service answered something unreadable; retry, and ask the user to check the device if it keeps failing.",
    );
  return r as ToolReply;
}

/**
 * What a failed `ensureService` / `request` throws: a DeviceAccessError as its actionable text, a
 * ToolError (the kernel's own, e.g. the command review's refusal) as is, an abort as is, and
 * anything else as a generic retryable error (the cause goes to the log only).
 */
function failure(deps: BrowserDeps, call: ToolCallContext, e: unknown, starting: boolean): unknown {
  const mapped = deviceAccessToolError(e);
  if (mapped !== e) return mapped;
  if (e instanceof ToolError || (e instanceof Error && e.name === "ToolError")) return e;
  if (call.signal.aborted) return e;
  deps.log?.warn(starting ? "browser service start failed" : "browser service call failed", {
    err: e,
  });
  if (starting) return new ToolError(START_FAILED_MESSAGE);
  return new ToolError(
    "The browser service in the device failed; retry, and ask the user to check the device if it keeps failing.",
  );
}

/**
 * One request to the daemon for a tool call: owner check, `ensureService`, `request`, then the
 * refused hosts to `reportBlockedHosts` (on success and failure alike). Resolves the ok reply;
 * a failure reply or a device access refusal throws an actionable ToolError. A `restart` reply
 * (the daemon installed the browser into the provider's install directory and sealed it, then
 * exits: capybara-hq/plugins#209) starts the service again, reviewed like every start, at most
 * {@link RESTART_ATTEMPTS} times, all in this call: while `ensureService` still reports the old
 * process (its start time) no request goes to it, and a request failing while the new one comes
 * up is retried, both with growing pauses for at most {@link RESTART_WAIT_MS}. An `installing`
 * reply (the daemon's first start is still downloading the browser, capybara-hq/plugins#311) is
 * asked again with growing pauses for at most {@link INSTALL_WAIT_MS}, then passed on as an
 * actionable error that says how far the download got.
 *
 * Every request carries the call's conversation and the root of its conversation tree, taken
 * from the kernel's tool call context and written after the operation, so no operation field
 * (built from tool input) can name another conversation (tab ownership spec §3).
 */
export async function runRequest(
  deps: BrowserDeps,
  call: ToolCallContext,
  req: ToolOp,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<OkReply> {
  assertOwner(call);
  let reply: ToolReply;
  // set once the daemon answered `restart`: the start time of the process that is exiting (the
  // next start runs the sealed browser), and when this call stops waiting for that
  let exiting: { startedAt: string | null } | undefined;
  let waitUntil = 0;
  let pauseMs = RESTART_PAUSE_FIRST_MS;
  // set at the first `installing` reply: when this call stops asking, and the next pause
  const installWait = deps.installWait ?? {
    maxMs: INSTALL_WAIT_MS,
    firstPauseMs: INSTALL_PAUSE_FIRST_MS,
  };
  let installUntil: number | undefined;
  let installPauseMs = installWait.firstPauseMs;
  const waitMore = async () => {
    if (call.signal.aborted || Date.now() + pauseMs > waitUntil) return false;
    await pause(pauseMs, call.signal);
    pauseMs = Math.min(pauseMs * 2, RESTART_PAUSE_MAX_MS);
    return !call.signal.aborted;
  };
  for (let restarts = 0; ; ) {
    let startedAt: string | null;
    try {
      ({ startedAt } = await deps.deviceAccess.ensureService(call, await deps.serviceSpec()));
    } catch (e) {
      throw failure(deps, call, e, true);
    }
    // the old process is still running (it closes its browser first): it would only answer
    // `restart` again or drop the request, so wait for it to go
    if (exiting !== undefined && startedAt !== null && startedAt === exiting.startedAt) {
      if (await waitMore()) continue;
      if (call.signal.aborted) throw failure(deps, call, call.signal.reason, true);
      throw new ToolError(RESTARTING_MESSAGE);
    }
    let dispatched = false;
    try {
      const body = await requestBody(deps, call, req);
      dispatched = true;
      reply = parseReply(
        await deps.deviceAccess.request(call, { service: SERVICE, body, timeoutMs }),
      );
    } catch (e) {
      // The service may have acted before a transport failure. Only an explicit pre-action
      // restart or install reply can retry a protected operation.
      if (dispatched && siteActionOf(req) !== undefined) {
        if (call.signal.aborted) throw failure(deps, call, e, false);
        throw new ToolError(
          "The browser lost the site action's reply. Its outcome is unknown. Check the site before calling the tool again.",
        );
      }
      // the sealed daemon may still be exiting, or the new one not yet listening
      if (exiting !== undefined && !call.signal.aborted) {
        if (await waitMore()) continue;
        if (!call.signal.aborted) throw new ToolError(RESTARTING_MESSAGE);
      }
      throw failure(deps, call, e, false);
    }
    // the daemon is installing the browser: asked again after a pause while this call may wait,
    // else its answer (with the download's progress) goes to the model
    if (!reply.ok && reply.error === "installing") {
      installUntil ??= Date.now() + installWait.maxMs;
      if (call.signal.aborted || Date.now() + installPauseMs > installUntil) break;
      await pause(installPauseMs, call.signal);
      installPauseMs = Math.min(installPauseMs * 2, INSTALL_PAUSE_MAX_MS);
      if (call.signal.aborted) break;
      continue;
    }
    if (reply.ok || reply.error !== "restart") break;
    if (restarts >= RESTART_ATTEMPTS) throw new ToolError(RESTARTING_MESSAGE);
    restarts++;
    exiting = { startedAt };
    waitUntil = Date.now() + RESTART_WAIT_MS;
    pauseMs = RESTART_PAUSE_FIRST_MS;
  }
  return finishReply(deps, call, req, reply);
}

/**
 * One request to a running daemon only (`ifRunning`: never starts the service or resumes the
 * device; watched waits, browser long waits spec §6.1). The owner check, the conversation fields,
 * then the reply as {@link runRequest} handles it. A stopped device or service rejects with the
 * kernel's `DeviceAccessError` `not_running`, passed on as it is.
 */
export async function requestIfRunning(
  deps: BrowserDeps,
  call: ToolCallContext,
  req: ToolOp,
  timeoutMs: number,
): Promise<OkReply> {
  assertOwner(call);
  const body = await requestBody(deps, call, req);
  let reply: ToolReply;
  try {
    reply = parseReply(
      await deps.deviceAccess.request(call, { service: SERVICE, body, timeoutMs, ifRunning: true }),
    );
  } catch (e) {
    if (deviceAccessCode(e) === "not_running") throw e;
    throw failure(deps, call, e, false);
  }
  return finishReply(deps, call, req, reply);
}

/**
 * The live loopback ports of the call's conversation tree (the kernel's grants held by its root;
 * none while the tree is unattended). A read that fails closes every port: the daemon's per-tab
 * check then refuses the tree's loopback requests, which report the port again.
 */
async function liveLoopbackPorts(deps: BrowserDeps, call: ToolCallContext): Promise<number[]> {
  try {
    const grants = await deps.deviceAccess.loopbackPorts({
      orgId: call.orgId,
      conversationId: call.conversationId,
      accountId: call.accountId,
      service: SERVICE,
    });
    return grants.map((g) => g.port);
  } catch (e) {
    deps.log?.warn("browser loopback ports unreadable", {
      error: e instanceof Error ? e.message : String(e),
    });
    return [];
  }
}

async function liveSiteGrants(
  deps: BrowserDeps,
  call: ToolCallContext,
): Promise<SiteAccessGrant[]> {
  try {
    const grants = await deps.deviceAccess.siteGrants({
      orgId: call.orgId,
      conversationId: call.conversationId,
      accountId: call.accountId,
      service: SERVICE,
    });
    return grants.map(({ action, origin, expiresAt }) => ({ action, origin, expiresAt }));
  } catch (error) {
    deps.log?.warn("browser site grants unreadable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * The operation, trusted call identities and approval, and fresh site and loopback grants for
 * each daemon request.
 */
async function requestBody(
  deps: BrowserDeps,
  call: ToolCallContext,
  req: ToolOp,
): Promise<Uint8Array> {
  const {
    siteAccess: _untrustedApproval,
    siteGrants: _untrustedGrants,
    ...op
  } = req as ToolRequest;
  const siteAccess = call.siteAccess;
  const [loopbackPorts, siteGrants] = await Promise.all([
    liveLoopbackPorts(deps, call),
    liveSiteGrants(deps, call),
  ]);
  const sent: ToolRequest = {
    ...op,
    conversationId: call.conversationId,
    rootConversationId: call.rootConversationId,
    loopbackPorts,
    ...(siteAccess === undefined ? {} : { siteAccess }),
    siteGrants,
  };
  return new TextEncoder().encode(JSON.stringify(sent));
}

/**
 * How long a panel's refresh waits for the service to answer again (a grant may restart it). With
 * the last {@link REFRESH_REQUEST_MS} request and the kernel's grant refresh (8 s under a route
 * deadline) it keeps a grant route under the kernel's 30 s route budget.
 */
export const LOOPBACK_REFRESH_WAIT_MS = 12_000;

/**
 * Pushes the conversation tree's live loopback ports to the running daemon outside a tool call
 * (the person's grant or remove in the panel, a panel opening): an `ifRunning` `loopback_ports`
 * request with the panel route's viewer scope, so nothing is started, resumed or bound. Runs only
 * inside the panel's route handler: the kernel refuses the scope anywhere else. A grant changes
 * the service's network and may restart it: the request is asked again with growing pauses for up
 * to `waitMs` (0: once).
 * Resolves whether the daemon took the set; never throws (the daemon keeps its saved copy, and
 * the tree's next tool call sends the set anyway).
 */
export async function refreshLoopbackPorts(
  deps: {
    deviceAccess: Pick<DeviceAccessCtx, "loopbackPorts" | "request">;
    log?: BrowserDeps["log"] | undefined;
  },
  scope: { orgId: string; accountId: string; conversationId: string },
  waitMs: number,
): Promise<boolean> {
  // bounds the pauses between attempts; each request has its own timeout
  const signal = AbortSignal.timeout(waitMs + REFRESH_REQUEST_MS);
  const until = Date.now() + waitMs;
  let pauseMs = RESTART_PAUSE_FIRST_MS;
  for (;;) {
    let ports: number[];
    try {
      // read first: a conversation without a device (or not the account's) refuses here, so
      // the request below never binds a device to it
      ports = (await deps.deviceAccess.loopbackPorts({ ...scope, service: SERVICE })).map(
        (g) => g.port,
      );
    } catch {
      return false;
    }
    try {
      const sent: ToolRequest = {
        op: "loopback_ports",
        conversationId: scope.conversationId,
        rootConversationId: scope.conversationId,
        loopbackPorts: ports,
      };
      const body = new TextEncoder().encode(JSON.stringify(sent));
      const reply = parseReply(
        // the viewer's own scope, not a call: the kernel admits it only in this route, for its
        // verified viewer, ifRunning, within the route's budget
        await deps.deviceAccess.request(scope, {
          service: SERVICE,
          body,
          timeoutMs: REFRESH_REQUEST_MS,
          ifRunning: true,
        }),
      );
      if (reply.ok) return true;
    } catch (e) {
      if (Date.now() + pauseMs > until || signal.aborted) {
        deps.log?.warn("browser loopback refresh not delivered", {
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      }
    }
    if (Date.now() + pauseMs > until || signal.aborted) return false;
    await pause(pauseMs, signal);
    pauseMs = Math.min(pauseMs * 2, RESTART_PAUSE_MAX_MS);
  }
}

/** How long one refresh request may take. */
const REFRESH_REQUEST_MS = 5_000;

const isPort = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535;

/** The refused hosts reported, then the ok reply, or the failure reply as an actionable ToolError. */
async function finishReply(
  deps: BrowserDeps,
  call: ToolCallContext,
  req: ToolOp,
  reply: ToolReply,
): Promise<OkReply> {
  const tabs = tabCountOf(reply);
  const tail = tabs === undefined ? "" : `\n${tabsLine(tabs)}`;
  if (!reply.ok && reply.error === "site_access") {
    const challenge: unknown = reply.siteAccess;
    if (call.siteAccess === undefined && validSiteChallenge(challenge, req)) {
      await deps.deviceAccess.requestSiteAccess(call, {
        service: SERVICE,
        origin: challenge.origin,
        action: challenge.action,
        detail: challenge.detail,
      });
      throw new ToolError(
        `This page is on ${challenge.origin}. ${SITE_ACTION_TEXT[challenge.action]} there uses the user's browser session and needs approval for this call. An approval was requested. Use browser_snapshot to inspect the page while waiting.${tail}`,
      );
    }
    throw daemonToolError(reply.error, reply.message, tail);
  }
  // each host with its port and the layer the daemon read from the device's proxy: the kernel
  // asks about a `device` host it can offer, asks for a `loopback` port, and writes the
  // private-address note for any other `address` one
  const hosts: ServiceBlockedHost[] = Array.isArray(reply.blockedHosts)
    ? reply.blockedHosts.flatMap((h: unknown) => {
        const b = h as Partial<BlockedHost> | null;
        if (typeof b !== "object" || b === null || typeof b.host !== "string" || b.host === "")
          return [];
        const layer = b.layer === "address" ? "address" : "device";
        return [
          {
            host: b.host,
            ...(isPort(b.port) ? { port: b.port } : {}),
            layer,
            ...(layer === "address" && b.class === "loopback" ? { class: "loopback" } : {}),
          } as const,
        ];
      })
    : [];
  if (hosts.length > 0)
    deps.deviceAccess.reportBlockedHosts(call, hosts, {
      ...(reply.ok && reply.page !== undefined ? { url: reply.page.url } : {}),
      service: SERVICE,
    });
  if (!reply.ok) throw daemonToolError(reply.error, reply.message, tail);
  return reply;
}

/** The page line every result starts with (after the takeover note, if any). */
function pageLine(page: NonNullable<OkReply["page"]>): string {
  const viewport = page.viewport;
  const size =
    viewport === undefined
      ? ""
      : ` Viewport ${viewport.width}x${viewport.height} (${viewport.name}).`;
  return `Page: ${page.title === "" ? "(no title)" : page.title} - ${page.url} (tab ${page.tabId})${size}`;
}

/**
 * The tool result of an ok reply: the takeover note when the person had control (spec §9), the
 * page line (or that the conversation has no tab yet), the daemon's text, the pending dialog's
 * line (dialogs spec §5), the tab count line, and the screenshot as an image block.
 */
export function toResult(reply: OkReply): ToolResult {
  const lines: string[] = [];
  if (reply.userControlledSince !== undefined)
    lines.push(
      reply.page === undefined
        ? `The user controlled the browser from ${reply.userControlledSince}.`
        : `The user controlled the browser from ${reply.userControlledSince}; now at ${reply.page.url} (${reply.page.title}).`,
    );
  lines.push(reply.page === undefined ? NO_TAB_MESSAGE : pageLine(reply.page));
  if (reply.text !== undefined && reply.text !== "") lines.push(reply.text);
  // a dialog still pending on one of the conversation's tabs: every result names it
  if (reply.dialog !== undefined) lines.push(dialogLine(reply.dialog));
  const tabs = tabCountOf(reply);
  if (tabs !== undefined) lines.push(tabsLine(tabs));
  return {
    content: [
      { type: "text", text: lines.join("\n") },
      ...(reply.image === undefined
        ? []
        : [{ type: "image" as const, mimeType: "image/jpeg", data: reply.image }]),
    ],
  };
}
