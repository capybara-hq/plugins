// How the daemon runs the agents' CLIs: found on the login PATH (never through a shell), kept in
// the daemon's own process group (the device ends a host service by signalling that group, so an
// agent and everything it started go with the daemon however it ends), and stopped one at a time
// by signalling the agent's process tree. A process's descendants are recorded while it runs, so
// what it started is ended too once it exited (its children are then no longer its children).
// Every wait is bounded. Also the line and JSON-RPC plumbing the drivers share.

import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
  spawnSync,
} from "node:child_process";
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

/** One `ps` listing: each process's parent. */
type ProcessTable = Map<number, number>;

function parseTable(stdout: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of stdout.split("\n")) {
    const [c, p] = line.trim().split(/\s+/).map(Number);
    if (c === undefined || p === undefined || !Number.isInteger(c) || !Number.isInteger(p))
      continue;
    table.set(c, p);
  }
  return table;
}

/** The process table, without blocking the daemon (bounded: an empty table after 5 s). */
function processTable(): Promise<ProcessTable> {
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 }, (_e, out) =>
      resolve(parseTable(typeof out === "string" ? out : "")),
    );
  });
}

/** `pid` and its descendants in `table` (parents before children). */
function treeIn(table: ProcessTable, pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const [c, p] of table) children.set(p, [...(children.get(p) ?? []), c]);
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    for (const c of children.get(out[i] as number) ?? []) if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** `pid` and its descendants, from one `ps` listing (parents before children). */
export function treePids(pid: number): number[] {
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 });
  return treeIn(parseTable(r.stdout ?? ""), pid);
}

/**
 * The descendants seen of each process this daemon started (never the process itself), kept
 * until it is ended or swept: once a process exits, its children belong to launchd and only this
 * record still names them.
 */
const descendants = new Map<ChildProcessWithoutNullStreams, Set<number>>();
/** How often the descendants of the running processes are recorded (one `ps` for all). */
export const TRACK_EVERY_MS = 1000;
/** The first records after a spawn come sooner: a short probe may start a child and exit. */
const EARLY_TRACK_MS = [50, 150, 300, 600];
let tracker: NodeJS.Timeout | undefined;
let recording: Promise<void> | undefined;

/** Records the current descendants of every running tracked process. */
function recordTrees(): Promise<void> {
  recording ??= (async () => {
    const live = [...descendants.entries()].filter(([c]) => c.pid !== undefined && !exited(c));
    if (live.length === 0) return;
    const table = await processTable();
    for (const [child, known] of live) {
      if (exited(child)) continue;
      for (const p of treeIn(table, child.pid as number).slice(1)) known.add(p);
    }
  })().finally(() => {
    recording = undefined;
  });
  return recording;
}

function track(child: ChildProcessWithoutNullStreams): void {
  descendants.set(child, new Set());
  if (tracker === undefined) {
    tracker = setInterval(() => {
      if (descendants.size === 0) {
        clearInterval(tracker);
        tracker = undefined;
        return;
      }
      void recordTrees();
    }, TRACK_EVERY_MS);
    tracker.unref();
  }
  for (const ms of EARLY_TRACK_MS)
    setTimeout(() => {
      if (!exited(child)) void recordTrees();
    }, ms).unref();
}

/**
 * The recorded descendants of `child` that still run as orphans of it: alive, and their parent
 * is launchd (pid 1), `child` itself or another recorded descendant (a pid reused by an unrelated
 * process since has another parent and is left alone).
 */
function orphansIn(table: ProcessTable, child: ChildProcessWithoutNullStreams): number[] {
  const known = descendants.get(child) ?? new Set<number>();
  const parents = new Set<number>([1, ...(child.pid !== undefined ? [child.pid] : []), ...known]);
  return [...known].filter((p) => {
    const parent = table.get(p);
    return parent !== undefined && parents.has(parent);
  });
}

const signal = (pids: number[], sig: NodeJS.Signals): void => {
  for (const p of pids) {
    try {
      process.kill(p, sig);
    } catch {
      // gone already
    }
  }
};

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Starts `file` with `args` (no shell) in the daemon's process group, with piped stdio. */
export function spawnAgent(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
): ChildProcessWithoutNullStreams {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // the daemon going away takes every agent process tree with it
    process.on("exit", () => {
      for (const child of running)
        if (child.pid !== undefined) signal(treePids(child.pid), "SIGKILL");
      for (const known of descendants.values()) signal([...known], "SIGKILL");
    });
  }
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    // never a group of its own: the device's group kill must reach every agent
    detached: false,
    shell: false,
  });
  running.add(child);
  track(child);
  child.once("exit", () => {
    running.delete(child);
    // what it started and left behind goes too (a stop already ended the tree: nothing is left)
    if (descendants.has(child)) void sweep(child);
  });
  // a process that could not start, or a signal that could not be sent: never thrown at the daemon
  child.on("error", () => {
    running.delete(child);
    if (child.pid === undefined) descendants.delete(child);
  });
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

/** Signals `pids` SIGTERM, then SIGKILL after `graceMs` to what is left (and what it started). */
async function endPids(pids: number[], graceMs: number): Promise<void> {
  if (pids.length === 0) return;
  signal(pids, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && pids.some(pidAlive)) await new Promise((r) => setTimeout(r, 25));
  const left = pids.filter(pidAlive);
  if (left.length === 0) return;
  const table = await processTable();
  signal([...new Set([...left, ...left.flatMap((p) => treeIn(table, p))])], "SIGKILL");
}

/** Ends what an exited process left running (its recorded descendants), then forgets it. */
async function sweep(child: ChildProcessWithoutNullStreams, graceMs = 500): Promise<void> {
  if (!descendants.has(child)) return;
  const table = await processTable();
  const orphans = orphansIn(table, child);
  descendants.delete(child);
  await endPids(orphans, graceMs);
}

/**
 * Ends a process and its descendants: SIGTERM to the tree (with every descendant recorded while
 * it ran), then SIGKILL after `graceMs` to what is left of it (and to what it started meanwhile).
 * A process that already exited still has what it left behind ended. The grace stays under the
 * device's own 2 s between its SIGTERM and SIGKILL of the daemon's group.
 */
export async function killTree(
  child: ChildProcessWithoutNullStreams,
  graceMs = 1000,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  running.delete(child);
  if (exited(child)) return sweep(child, graceMs);
  const table = await processTable();
  const pids = [...new Set([...treeIn(table, pid), ...orphansIn(table, child)])];
  descendants.delete(child);
  await endPids(pids, graceMs);
}

/** Ends every agent process this daemon started, and what exited ones left behind. */
export async function killAllAgents(): Promise<void> {
  await Promise.all([...new Set([...running, ...descendants.keys()])].map((c) => killTree(c, 500)));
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
      if (wasSkipping || line.trim() === "") continue;
      try {
        onLine(line);
      } catch {
        // a line the driver could not handle never takes the daemon down
      }
    }
  });
}

/** The last non-empty line of a CLI's output, cut to `max` characters (for a turn's error). */
export function lastLine(text: string, max = 500): string {
  const lines = text.split("\n").map((l) => l.trim());
  const line = lines.filter((l) => l !== "").at(-1) ?? text.trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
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
    // a descendant still holding the pipes must not keep the command pending
    void killTree(child, 500).then(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    });
  }, opts.timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (c) => resolve(c));
    });
    // a probe's leftovers never outlive it (they would run unsandboxed until the daemon exits)
    await killTree(child, 500);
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
