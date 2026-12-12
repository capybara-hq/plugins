import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeServiceMessage, ServiceMessageDecoder } from "@capybara-hq/plugin-sdk";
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
export async function startEventSink(dir: string): Promise<EventSink> {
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

/** A daemon on a fresh state directory (or `stateDir`) writing to a fresh event sink. */
export async function startTestDaemon(
  opts: Partial<DaemonOptions> & { stateDir?: string } = {},
): Promise<TestDaemon> {
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "cla-"));
  const sockDir = mkdtempSync(join(tmpdir(), "cls-"));
  const events = await startEventSink(sockDir);
  const socketPath = join(sockDir, "sock");
  const daemon = await startDaemon({
    socketPath,
    stateDir,
    eventSocketPath: events.socketPath,
    log: () => undefined,
    ...opts,
  });
  return {
    daemon,
    stateDir,
    socketPath,
    events,
    stop: async () => {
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
  approvals?: unknown[],
): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const decoder = new ServiceMessageDecoder();
    let reply: T | undefined;
    sock.on("connect", () => {
      sock.write(encodeServiceMessage(enc.encode(JSON.stringify({ kind: "request", approvals }))));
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
