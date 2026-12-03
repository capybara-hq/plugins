// How the daemon runs the agents' CLIs: found on the login PATH (never through a shell), started
// as the leader of their own process group so a stop ends everything they started, every wait
// bounded. Also the line and JSON-RPC plumbing the drivers share.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type Env = Record<string, string | undefined>;

/**
 * The environment an agent runs in: the login environment without Capybara's own variables (the
 * daemon's sockets and state directory are not the agent's business: a tool call that could reach
 * the event socket could forge what the conversation shows).
 */
export function agentEnv(env: Env): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith("CAPYBARA_")) out[k] = v;
  return out;
}

/** The first executable `name` on the environment's PATH (absolute entries only), or undefined. */
export function findExecutable(name: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** Every agent process this daemon started and has not seen exit. */
const running = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is gone already
  }
}

/** Starts `file` with `args` (no shell) as a process group leader with piped stdio. */
export function spawnAgent(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
): ChildProcessWithoutNullStreams {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // the daemon going away takes every agent process tree with it
    process.on("exit", () => {
      for (const child of running) signalGroup(child, "SIGKILL");
    });
  }
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    shell: false,
  });
  running.add(child);
  child.once("exit", () => running.delete(child));
  // a process that could not start, or a signal that could not be sent: never thrown at the daemon
  child.on("error", () => running.delete(child));
  // a closed pipe must not throw out of the daemon
  child.stdin.on("error", () => undefined);
  return child;
}

/** Resolves once the process is running, or rejects with the reason it could not start. */
export function spawned(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.pid !== undefined) {
      resolve();
      return;
    }
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
}

const exited = (child: ChildProcessWithoutNullStreams): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * Ends a process and everything in its process group: SIGTERM, then SIGKILL after `graceMs`
 * (and SIGKILL to the group once the leader is gone, for children that ignored SIGTERM).
 */
export async function killTree(
  child: ChildProcessWithoutNullStreams,
  graceMs = 2000,
): Promise<void> {
  if (child.pid === undefined) return;
  if (!exited(child)) {
    const gone = new Promise<void>((r) => child.once("exit", () => r()));
    signalGroup(child, "SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([gone, new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
    clearTimeout(timer);
  }
  signalGroup(child, "SIGKILL");
  running.delete(child);
}

/** Ends every agent process this daemon started. */
export async function killAllAgents(): Promise<void> {
  await Promise.all([...running].map((c) => killTree(c, 1000)));
}

/** Calls `onLine` with every line of a stream (lines over `maxBytes` are dropped). */
export function readLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  maxBytes = 32 * 1024 * 1024,
): void {
  let buf = "";
  let skipping = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let rest = chunk;
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl < 0) {
        if (!skipping) buf += rest;
        if (buf.length > maxBytes) {
          buf = "";
          skipping = true;
        }
        return;
      }
      const line = skipping ? "" : buf + rest.slice(0, nl);
      const wasSkipping = skipping;
      buf = "";
      skipping = false;
      rest = rest.slice(nl + 1);
      if (!wasSkipping && line.trim() !== "") onLine(line);
    }
  });
}

/** Keeps the last `max` characters written to a stream (an agent's stderr, for error messages). */
export function tail(stream: NodeJS.ReadableStream, max = 4096): () => string {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text = (text + chunk).slice(-max);
  });
  return () => text.trim();
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the program could not be started. */
  error?: string;
}

/** Runs a short command to its end, killed (with its process tree) after `timeoutMs`. */
export async function runCommand(
  file: string,
  args: string[],
  opts: { env: Env; cwd: string; timeoutMs: number; maxBytes?: number },
): Promise<RunResult> {
  const max = opts.maxBytes ?? 1024 * 1024;
  const child = spawnAgent(file, args, { cwd: opts.cwd, env: opts.env });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    if (stdout.length < max) stdout += c;
  });
  child.stderr.on("data", (c: string) => {
    if (stderr.length < max) stderr += c;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killTree(child, 500);
  }, opts.timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (c) => resolve(c));
    });
    return { code, stdout, stderr, timedOut };
  } catch (e) {
    return {
      code: null,
      stdout,
      stderr,
      timedOut,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
    // a command that left children behind in its group
    if (child.pid !== undefined) void killTree(child, 0);
  }
}

/** A JSON-RPC error a peer answered with. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

/**
 * JSON-RPC over a child's stdio, one JSON object per line (Codex's app-server leaves out the
 * `jsonrpc` member, ACP requires it). Every request is bounded by a timeout.
 */
export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private closedError: Error | undefined;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly handlers: {
      jsonrpc: boolean;
      onNotification: (method: string, params: Json) => void;
      onRequest: (id: number | string, method: string, params: Json, peer: JsonRpcPeer) => void;
      onClose: (reason: string) => void;
    },
  ) {
    const stderr = tail(child.stderr);
    readLines(child.stdout, (line) => this.onLine(line));
    child.once("close", (code, signal) => {
      const why = stderr() || `exited (${signal ?? `code ${code}`})`;
      this.closedError = new Error(why);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(this.closedError);
      }
      this.pending.clear();
      this.handlers.onClose(why);
    });
  }

  private write(body: Json): void {
    if (this.closedError !== undefined || this.child.stdin.destroyed) return;
    this.child.stdin.write(
      `${JSON.stringify(this.handlers.jsonrpc ? { jsonrpc: "2.0", ...body } : body)}\n`,
    );
  }

  request<T = Json>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.closedError !== undefined) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ id, method, ...(params !== undefined && { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params !== undefined && { params }) });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  private onLine(line: string): void {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return; // not a protocol line
    }
    if (typeof m !== "object" || m === null) return;
    const params = (typeof m.params === "object" && m.params !== null ? m.params : {}) as Json;
    if (typeof m.method === "string") {
      if (m.id !== undefined && m.id !== null)
        this.handlers.onRequest(m.id as number | string, m.method, params, this);
      else this.handlers.onNotification(m.method, params);
      return;
    }
    if (typeof m.id !== "number") return;
    const p = this.pending.get(m.id);
    if (p === undefined) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error !== undefined && m.error !== null) {
      const err = m.error as { code?: number; message?: string; data?: unknown };
      p.reject(
        new RpcError(err.code ?? -1, err.message ?? "The agent refused the request.", err.data),
      );
    } else p.resolve(m.result);
  }
}

/** Waits for `p`, or rejects with `message` after `ms`. */
export async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first version-looking token of a `--version` output (`2.1.325 (Claude Code)` → `2.1.325`). */
export function parseVersion(output: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/.exec(output)?.[0];
}

/** True when `version`'s major.minor is below `min` (`"2.1"`). */
export function olderThan(version: string, min: string): boolean {
  const [a = 0, b = 0] = version.split(/[.-]/).map(Number);
  const [x = 0, y = 0] = min.split(".").map(Number);
  return a < x || (a === x && b < y);
}

/** An ISO time from seconds or milliseconds since the epoch, or an ISO-ish string. */
export function isoTime(x: unknown): string | null {
  if (typeof x === "number" && Number.isFinite(x) && x > 0)
    return new Date(x < 1e12 ? x * 1000 : x).toISOString();
  if (typeof x === "string" && x.trim() !== "") {
    const t = Date.parse(x);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

/** A percentage clamped to 0–100 with one decimal. */
export const percent = (x: number): number => Math.max(0, Math.min(100, Math.round(x * 10) / 10));

/** A short one-line summary of a tool input for an activity or request title. */
export function summarize(input: unknown, max = 200): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input.slice(0, max);
  if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "file_path", "path", "url", "pattern", "query", "description"]) {
      const v = o[k];
      if (typeof v === "string" && v !== "") return v.slice(0, max);
      if (Array.isArray(v) && v.every((p) => typeof p === "string"))
        return v.join(" ").slice(0, max);
    }
  }
  return JSON.stringify(input).slice(0, max);
}
