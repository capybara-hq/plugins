// The local agents daemon: a host service listening on its unix socket. A request connection
// carries one JSON body and gets one reply, then ends. The kernel's own bodies come first: the
// roll check (busy while a turn runs) and the conversation-deleted notice.

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  encodeServiceMessage,
  isRollCheck,
  parseConversationDeleted,
  parseServiceControlEnvelope,
  parseServiceRequestEnvelope,
  ServiceMessageDecoder,
  type ServiceRequestEnvelope,
} from "@capybara-hq/plugin-sdk";
import { RealRegistry } from "./drivers/registry.js";
import { EventEmitter } from "./events.js";
import { LaunchError } from "./failure.js";
import { observeLaunch } from "./observation-channel.js";
import {
  type AgentDetection,
  type AgentKind,
  type AgentRegistry,
  type AgentReply,
  type AgentRequest,
  isAgentKind,
} from "./protocol.js";
import {
  isReported,
  isRequestClosed,
  MAX_CONVERSATION_ID,
  SessionManager,
  SessionStore,
  TreeGone,
} from "./sessions.js";
import { ServiceRestarting } from "./trees.js";

export interface DaemonOptions {
  /** The unix socket to listen on (`CAPYBARA_SERVICE_SOCKET`). */
  socketPath: string;
  placementId?: string | undefined;
  /** The service state directory (`CAPYBARA_SERVICE_STATE`): the sessions live here. */
  stateDir: string;
  /** The device's event socket (`CAPYBARA_SERVICE_EVENT_SOCKET`); events are dropped without it. */
  eventSocketPath?: string | undefined;
  /** The agents' detection, usage and drivers (default: the CLIs installed on this machine). */
  registry?: AgentRegistry;
  /** The directory free mode runs in (default the person's home directory). */
  home?: string;
  /** How long a lost event connection waits before it is tried again. */
  eventRetryMs?: number;
  log?: (message: string) => void;
}

export interface Daemon {
  sessions: SessionManager;
  detectInBackground(): void;
  close(): Promise<void>;
}

const ENC = new TextEncoder();
const DEC = new TextDecoder();

const fail = (e: unknown): AgentReply =>
  e instanceof ServiceRestarting
    ? { ok: false, code: "service_restarting", reason: e.reason, error: e.message }
    : {
        ok: false,
        error:
          e instanceof LaunchError && e.diagnostic
            ? e.failureCode
            : e instanceof Error
              ? e.message
              : String(e),
        ...(e instanceof LaunchError && !isReported(e) && { failureCode: e.failureCode }),
        ...(e instanceof TreeGone && { code: "tree_gone" as const }),
        ...(isReported(e) && { reported: true as const }),
        ...(isRequestClosed(e) && { code: "request_closed" as const }),
      };

const str = (x: unknown): x is string => typeof x === "string" && x !== "";
/** A conversation id: its bytes name its session directory, so its length is bounded. */
const convId = (x: unknown): x is string => str(x) && x.length <= MAX_CONVERSATION_ID;

/** Reads a request body into a typed request, or the reason it is not one. */
export function parseRequest(raw: Uint8Array): AgentRequest | string {
  let x: unknown;
  try {
    x = JSON.parse(DEC.decode(raw));
  } catch {
    return "The request is not JSON.";
  }
  if (typeof x !== "object" || x === null) return "The request must be a JSON object.";
  const r = x as Record<string, unknown>;
  const only = (...keys: string[]) =>
    Object.keys(r).every((key) => key === "op" || keys.includes(key));
  if (r.background !== undefined && typeof r.background !== "boolean") return "Invalid background.";
  switch (r.op) {
    case "detect":
      if (!only("background")) return "Invalid detect.";
      return { op: "detect", ...(r.background === true && { background: true }) };
    case "usage":
      return only("kind", "background") && isAgentKind(r.kind)
        ? { op: "usage", kind: r.kind, ...(r.background === true && { background: true }) }
        : "usage needs a known kind.";
    case "start":
      if (
        !only("conversationId", "messageId", "kind", "cwd", "mode", "model", "effort", "text") ||
        (r.model !== undefined && !str(r.model)) ||
        (r.effort !== undefined && !str(r.effort))
      )
        return "Invalid start.";
      if (!convId(r.conversationId) || !isAgentKind(r.kind) || !str(r.messageId))
        return "start needs conversationId, kind and messageId.";
      if (r.mode !== undefined && !str(r.mode)) return "Invalid mode.";
      if (typeof r.text !== "string") return "start needs text.";
      if (r.cwd !== null && !str(r.cwd)) return "start needs cwd (a path, or null for free mode).";
      return {
        op: "start",
        conversationId: r.conversationId,
        kind: r.kind,
        cwd: r.cwd as string | null,
        ...(str(r.model) && { model: r.model }),
        ...(str(r.effort) && { effort: r.effort }),
        ...(str(r.mode) && { mode: r.mode }),
        text: r.text,
        messageId: r.messageId,
      };
    case "send":
      if (
        !only("conversationId", "messageId", "text", "interrupt") ||
        typeof r.interrupt !== "boolean"
      )
        return "Invalid send.";
      if (!convId(r.conversationId) || !str(r.messageId) || typeof r.text !== "string")
        return "send needs conversationId, messageId and text.";
      return {
        op: "send",
        conversationId: r.conversationId,
        text: r.text,
        messageId: r.messageId,
        interrupt: r.interrupt === true,
      };
    case "answer":
      if (!only("conversationId", "requestId", "optionId")) return "Invalid answer.";
      if (!convId(r.conversationId) || !str(r.requestId) || !str(r.optionId))
        return "answer needs conversationId, requestId and optionId.";
      return {
        op: "answer",
        conversationId: r.conversationId,
        requestId: r.requestId,
        optionId: r.optionId,
      };
    case "stop":
    case "delete":
      return only("conversationId") && convId(r.conversationId)
        ? { op: r.op, conversationId: r.conversationId }
        : `${r.op} needs conversationId.`;
    default:
      return "Unknown request.";
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`local-agents daemon: ${m}\n`));
  const registry =
    opts.registry ?? new RealRegistry(opts.home !== undefined ? { home: opts.home } : {});
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  const emitter = new EventEmitter({
    socketPath: opts.eventSocketPath,
    outboxFile: join(opts.stateDir, "outbox.jsonl"),
    ...(opts.eventRetryMs !== undefined && { retryMs: opts.eventRetryMs }),
    log,
  });
  const sessions = new SessionManager({
    placementId: opts.placementId,
    store: new SessionStore(opts.stateDir),
    emitter,
    registry,
    ...(opts.home !== undefined && { home: opts.home }),
    log,
  });
  // Reconcile pending terminal notices before delivery can compact their journal evidence.
  await emitter.init(true);
  await sessions.recover();
  emitter.resumeDelivery();

  const probes = inventoryProbes(registry, emitter, log);

  async function handle(req: AgentRequest, envelope: ServiceRequestEnvelope): Promise<AgentReply> {
    if (envelope.admission && !["start", "send", "answer"].includes(req.op))
      throw Error("Unexpected admission.");
    switch (req.op) {
      case "detect":
        if (req.background === true) {
          probes.detectInBackground();
          return { ok: true };
        }
        return { ok: true, agents: await probes.detect() };
      case "usage":
        if (req.background === true) {
          return probes.usage(req.kind);
        }
        return { ok: true, usage: await registry.usage(req.kind) };
      default: {
        const code = await sessions.handle(req, envelope.admission, envelope.dispatchGeneration);
        return code ? { ok: true, code } : { ok: true };
      }
    }
  }

  const sockets = new Set<Socket>();
  const write = (sock: Socket, value: unknown): void => {
    if (!sock.destroyed) sock.write(encodeServiceMessage(ENC.encode(JSON.stringify(value))));
  };

  function onConnection(sock: Socket): void {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    const decoder = new ServiceMessageDecoder();
    let envelope: ServiceRequestEnvelope | undefined;
    let handled = false;
    sock.on("data", (chunk: Buffer) => {
      let messages: Uint8Array[];
      try {
        messages = decoder.push(chunk);
      } catch {
        sock.destroy();
        return;
      }
      for (const raw of messages) {
        if (handled) return;
        if (!envelope) {
          const control = parseServiceControlEnvelope(raw);
          if (control) {
            handled = true;
            void sessions
              .control(control)
              .then(
                (r) => write(sock, r),
                (e) => write(sock, fail(e)),
              )
              .finally(() => sock.end());
            return;
          }
          const first = parseServiceRequestEnvelope(raw);
          // Network routes are for sandbox services. Never route a host operation.
          if (
            !first ||
            first.route !== undefined ||
            (first.admission &&
              (!first.dispatchGeneration ||
                first.dispatchGeneration !== sessions.dispatchGeneration()))
          ) {
            handled = true;
            write(sock, fail("Invalid service envelope."));
            sock.end();
            return;
          }
          envelope = first;
          continue;
        }

        handled = true;
        // the kernel's conversation-deleted notice: sent to sandbox services; a host service gets
        // none (the plugin's `delete` request removes a session), so this only keeps the daemon
        // correct if one ever comes
        const deleted = parseConversationDeleted(raw);
        if (!envelope.admission && deleted !== null) {
          sessions
            .handle({ op: "delete", conversationId: deleted.conversationId })
            .then(() => write(sock, { ok: true }))
            .catch((e: unknown) => write(sock, fail(String(e))))
            .finally(() => sock.end());
          continue;
        }
        if (!envelope.admission && isRollCheck(raw)) {
          const reason = sessions.busyReason();
          write(sock, reason === undefined ? { busy: false } : { busy: true, reason });
          sock.end();
          continue;
        }
        const req = parseRequest(raw);
        const reply =
          typeof req === "string" ? Promise.resolve(fail(req)) : handle(req, envelope).catch(fail);
        void reply.then((r) => {
          write(sock, r);
          sock.end();
        });
      }
    });
  }

  if (existsSync(opts.socketPath)) unlinkSync(opts.socketPath);
  const server: Server = createServer(onConnection);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const mask = process.umask(0o177);
    try {
      server.listen(opts.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(mask);
    }
  });
  chmodSync(opts.socketPath, 0o600);

  const observation = observeLaunch(opts.placementId, sessions);
  let closing = false;
  return {
    sessions,
    detectInBackground: probes.startup,
    async close() {
      if (closing) return;
      closing = true;
      // The device lifeline guard signals SIGTERM on EOF. Fence buffered calls
      // synchronously, even if the crashed device left its marker behind.
      sessions.invalidateDispatch();
      observation?.close();
      probes.close();
      await new Promise<void>((r) => {
        server.close(() => r());
        for (const s of sockets) s.destroy();
      });
      // every agent process tree ends with the daemon
      await sessions.close();
      await registry.close?.();
      await emitter.close();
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

function inventoryTimestamp(value: string | undefined): value is string {
  return (
    value?.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

// At most one startup scan and one on-demand scan. Waiting behind startup
// would spend the manual request's deadline on observations it cannot use.
function inventoryProbes(
  registry: AgentRegistry,
  emitter: EventEmitter,
  log: (message: string) => void,
) {
  let generation = 0;
  let inventory: AgentDetection[] | undefined;
  let manual: ReturnType<AgentRegistry["detect"]> | undefined;
  let publishManual = false;
  let startupReportDue = false;
  const usage = new Map<AgentKind, number>();
  const queued = new Map<AgentKind, string>();
  async function scan() {
    const id = ++generation;
    inventory = undefined;
    queued.clear();
    const agents = await registry.detect();
    if (id !== generation) return agents;
    inventory = agents;
    // A foreground scan superseding startup inherits its inventory report.
    if (startupReportDue || publishManual) {
      await emitter.emit({ detect: agents });
      if (id === generation) startupReportDue = false;
    }
    return agents;
  }
  function detect(background = false) {
    if (background) publishManual = true;
    manual ??= scan().finally(() => {
      manual = undefined;
      publishManual = false;
    });
    return manual;
  }
  // Keep one probe per tool. A new scan clears any queued request from
  // the preceding inventory before it can launch.
  function runUsage(kind: AgentKind, inventoryAt: string) {
    const id = generation;
    usage.set(kind, id);
    const startedAt = new Date().toISOString();
    void registry
      .usage(kind)
      .catch(() => ({ unsupported: true as const, reason: "The agent did not report usage." }))
      .then((report) => {
        if (id === generation)
          return emitter.emit({ usage: { kind, inventoryAt, startedAt, report } });
      })
      .catch((e: unknown) => log(`background usage-${kind}: ${String(e)}`))
      .finally(() => {
        usage.delete(kind);
        const next = queued.get(kind);
        if (next !== undefined) {
          queued.delete(kind);
          runUsage(kind, next);
        }
      });
  }
  const failed = (e: unknown) => log(`background detect: ${String(e)}`);
  return {
    startup() {
      if (generation) return;
      startupReportDue = true;
      void scan().catch(failed);
    },
    close() {
      generation++;
      inventory = undefined;
      queued.clear();
    },
    detect,
    detectInBackground() {
      if (!publishManual) void detect(true).catch(failed);
    },
    usage(kind: AgentKind): AgentReply {
      const inventoryAt = inventory?.find((a) => a.kind === kind)?.checkedAt;
      const active = usage.get(kind);
      if (!inventoryTimestamp(inventoryAt))
        return {
          ok: false,
          error: "Device inventory is unavailable. Retry after the scan completes.",
        };
      if (active === undefined) runUsage(kind, inventoryAt);
      else if (active !== generation) queued.set(kind, inventoryAt);
      return { ok: true };
    },
  };
}
