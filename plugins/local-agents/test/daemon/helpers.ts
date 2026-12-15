import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeServiceMessage,
  localAgentModeDigest,
  localAgentModePolicy,
  SERVICE_DISPATCH_GENERATION_FILE,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { type Daemon, type DaemonOptions, startDaemon } from "../../daemon/main.js";
import type { AgentReply } from "../../daemon/protocol.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** One decoded event body the daemon wrote to the device's event socket. */
export type Body = {
  conversationId: string;
  events?: { type: string; payload: Record<string, unknown> }[];
  state?: string;
  delta?: { messageId: string; text: string };
};

export interface EventSink {
  socketPath: string;
  bodies: Body[];
  seqs: number[];
  /** Resolves with the first body (already received or later) matching `pred`. */
  next(pred: (b: Body) => boolean): Promise<Body>;
  close(): Promise<void>;
}

/** A stand-in for the device's event socket: collects every frame the daemon writes. */
export async function startEventSink(
  dir: string,
  onEvent?: (body: Body) => void,
): Promise<EventSink> {
  const bodies: Body[] = [];
  const seqs: number[] = [];
  const waiters: { pred: (b: Body) => boolean; done: (b: Body) => void }[] = [];
  const conns = new Set<import("node:net").Socket>();
  const server: Server = createServer((sock) => {
    conns.add(sock);
    sock.on("close", () => conns.delete(sock));
    const decoder = new ServiceMessageDecoder();
    sock.on("data", (chunk: Buffer) => {
      for (const raw of decoder.push(chunk)) {
        const frame = JSON.parse(dec.decode(raw)) as { seq: number; body: string };
        const body = JSON.parse(Buffer.from(frame.body, "base64").toString("utf8")) as Body;
        seqs.push(frame.seq);
        bodies.push(body);
        onEvent?.(body);
        for (const w of [...waiters]) {
          if (w.pred(body)) {
            waiters.splice(waiters.indexOf(w), 1);
            w.done(body);
          }
        }
      }
    });
  });
  const socketPath = join(dir, "events.sock");
  await new Promise<void>((r) => server.listen(socketPath, r));
  return {
    socketPath,
    bodies,
    seqs,
    next(pred) {
      const hit = bodies.find(pred);
      if (hit !== undefined) return Promise.resolve(hit);
      return new Promise((done) => waiters.push({ pred, done }));
    },
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.destroy();
        server.close(() => r());
      }),
  };
}

export interface TestDaemon {
  daemon: Daemon;
  stateDir: string;
  socketPath: string;
  events: EventSink;
  stop(): Promise<void>;
}

const generations = new Map<string, string>();
export function reconnect({ socketPath, stateDir }: Pick<TestDaemon, "socketPath" | "stateDir">) {
  const generation = randomUUID();
  writeFileSync(join(stateDir, SERVICE_DISPATCH_GENERATION_FILE), generation, { mode: 0o600 });
  generations.set(socketPath, generation);
  return generation;
}

/** A daemon on a fresh state directory (or `stateDir`) writing to a fresh event sink. */
export async function startTestDaemon(
  opts: Partial<DaemonOptions> & { stateDir?: string; onEvent?: (body: Body) => void } = {},
): Promise<TestDaemon> {
  const stateDir = realpathSync(opts.stateDir ?? mkdtempSync(join(tmpdir(), "cla-")));
  const sockDir = mkdtempSync(join(tmpdir(), "cls-"));
  const events = await startEventSink(sockDir, opts.onEvent);
  const socketPath = join(sockDir, "sock");
  reconnect({ stateDir, socketPath });
  const daemon = await startDaemon({
    socketPath,
    stateDir,
    placementId: "placement",
    eventSocketPath: events.socketPath,
    log: () => undefined,
    home: stateDir,
    ...opts,
  });
  return {
    daemon,
    stateDir,
    socketPath,
    events,
    stop: async () => {
      generations.delete(socketPath);
      await daemon.close();
      await events.close();
      rmSync(sockDir, { recursive: true, force: true });
    },
  };
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** One request body exactly as given, on its own connection, as the device makes it. */
export function rawRequest<T = AgentReply>(
  socketPath: string,
  body: unknown,
  admission?: unknown,
  route?: unknown,
  dispatchGeneration = generations.get(socketPath),
): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const decoder = new ServiceMessageDecoder();
    let reply: T | undefined;
    sock.on("connect", () => {
      sock.write(
        encodeServiceMessage(
          enc.encode(
            JSON.stringify(
              body === undefined
                ? admission
                : {
                    kind: "request",
                    admission,
                    route,
                    ...(admission !== undefined && { dispatchGeneration }),
                  },
            ),
          ),
        ),
      );
      if (body !== undefined)
        sock.write(
          encodeServiceMessage(
            typeof body === "string" ? enc.encode(body) : enc.encode(JSON.stringify(body)),
          ),
        );
    });
    sock.on("data", (chunk: Buffer) => {
      for (const m of decoder.push(chunk)) reply = JSON.parse(dec.decode(m)) as T;
    });
    sock.on("error", reject);
    sock.on("close", () => {
      if (reply === undefined) reject(new Error("connection closed without a reply"));
      else resolve(reply);
    });
  });
}

/** The types of a conversation's events, in the order they arrived. */
export function eventTypes(events: EventSink, conversationId: string): string[] {
  return events.bodies
    .filter((b) => b.conversationId === conversationId)
    .flatMap((b) => b.events?.map((e) => e.type) ?? []);
}

export const turnEnded = (conversationId: string) => (b: Body) =>
  b.conversationId === conversationId && b.state === "idle";

/** Simulate the kernel for the original conversation scenarios. Raw wire tests use rawRequest. */
const bindings = new Map<
  string,
  { treeId: string; turnId: string; cwd: string; agent: string; mode: string }
>();
export async function admittedRequest<T = AgentReply>(
  socket: string,
  body: unknown,
  launchTreeId?: string,
): Promise<T> {
  const req = body as Record<string, string>;
  const key = `${socket}/${req.conversationId}`;
  if (!["start", "answer", "send"].includes(req.op ?? "") || !req.conversationId) {
    if (req.op === "stop" || req.op === "delete") bindings.delete(key);
    return rawRequest<T>(socket, body);
  }
  const active = bindings.get(key);
  const agent = req.kind ?? "claude";
  const current = active ?? {
    treeId: launchTreeId ?? crypto.randomUUID(),
    turnId: req.messageId ?? "closed",
    cwd: req.cwd === null ? "~/.capybara/workspace/device" : (req.cwd ?? process.cwd()),
    agent,
    mode: req.mode ?? localAgentModePolicy(agent, "person").mode,
  };
  const action =
    req.op === "answer"
      ? {
          kind: "answer",
          requestId: req.requestId,
          optionId: req.optionId,
          decision: req.optionId,
          route: "web",
          turnId: current.turnId,
        }
      : { kind: req.op === "send" && active ? "turn" : "launch", messageId: req.messageId };
  if (req.messageId) {
    current.turnId = req.messageId;
    bindings.set(key, current);
  }
  const answer = await rawRequest<T>(socket, body, {
    service: "local-agents.agents",
    placementId: "placement",
    treeId: current.treeId,
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    conversationId: req.conversationId,
    agent: current.agent,
    initiator: "person",
    root: current.cwd,
    cwd: current.cwd,
    mode: current.mode,
    modeDigest: localAgentModeDigest(current.agent, current.mode),
    action,
  });
  if (!active && (answer as AgentReply).ok === false) bindings.delete(key);
  return answer;
}
