// Session CLIs run in private process groups. Probes stay in the daemon group.
// Track descendants too, including those that later leave the group.

import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
  spawnSync,
} from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";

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

/** One process in a `ps` listing: its parent and its start time (as `ps` prints it). */
interface ProcessInfo {
  pgid: number;
  ppid: number;
  start: string;
}

/** One `ps` listing, by pid. */
type ProcessTable = Map<number, ProcessInfo>;

/**
 * pid, ppid and start time (`lstart`, to the second) of every process. The start time tells a
 * process from a later one that reuses its pid: a pid is only ever signalled while its start time
 * is the one recorded when it was seen as a descendant.
 */
const PS_ARGS = ["-A", "-o", "pid=,ppid=,pgid=,lstart="];
/** A fixed locale and zone, so a start time prints the same in every listing. */
const PS_ENV = { ...process.env, LC_ALL: "C", TZ: "UTC" };

function parseTable(stdout: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*\S)\s*$/.exec(line);
    if (m === null) continue;
    table.set(Number(m[1]), {
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      start: (m[4] as string).replace(/\s+/g, " "),
    });
  }
  return table;
}

/** The process table, without blocking the daemon (bounded: an empty table after 5 s). */
function processTable(): Promise<ProcessTable> {
  return new Promise((resolve) => {
    execFile("/bin/ps", PS_ARGS, { encoding: "utf8", timeout: 5000, env: PS_ENV }, (err, out) =>
      resolve(parseTable(!err && typeof out === "string" ? out : "")),
    );
  });
}

/** The process table, blocking for the initial durable record and the exit hook. */
function processTableSync(): ProcessTable {
  const r = spawnSync("/bin/ps", PS_ARGS, { encoding: "utf8", timeout: 5000, env: PS_ENV });
  return parseTable(r.status === 0 ? r.stdout : "");
}

/** `pid` and its descendants in `table` (parents before children). */
function treeIn(table: ProcessTable, pid: number): number[] {
  if (!table.has(pid)) return [];
  const children = new Map<number, number[]>();
  for (const [c, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), c]);
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    for (const c of children.get(out[i] as number) ?? []) if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** Processes proven to be ours: pid and the start time they had when seen as ours. */
type Proven = Map<number, string>;

/** `pid`'s tree in `table`, each with its start time (all of it proven by that one listing). */
function provenTree(table: ProcessTable, pid: number): Proven {
  const out: Proven = new Map();
  for (const p of treeIn(table, pid)) out.set(p, (table.get(p) as ProcessInfo).start);
  return out;
}

/** `pid` and its descendants, from one `ps` listing (parents before children). */
export function treePids(pid: number): number[] {
  return treeIn(processTableSync(), pid);
}

/**
 * The descendants seen of each process this daemon started (never the process itself), by pid
 * with their start time, kept until the process is ended or swept: once a process exits, its
 * children belong to launchd and only this record still names them. Every recording pass drops
 * the pids that are gone (or whose start time changed), so the record names only processes seen
 * alive as descendants at most a second ago.
 */
type Child = ChildProcessWithoutNullStreams;
const observers = new WeakMap<Child, (pids: [number, string][]) => void>();
export function recordProcess(child: Child, save: (pids: [number, string][]) => void) {
  if (child.pid === undefined) throw Error("Missing agent process.");
  const table = processTableSync();
  const tree = provenTree(table, child.pid);
  if (table.get(child.pid)?.pgid !== child.pid) throw Error("Missing private agent group.");
  const start = tree.get(child.pid);
  if (!start) throw Error("Could not verify the agent process.");
  groups.set(child, { pgid: child.pid, start });
  leaderStarts.set(child, start);
  const known = descendants.get(child);
  for (const [pid, birth] of tree) if (pid !== child.pid) known?.set(pid, birth);
  save([...tree]);
  observers.set(child, save);
}
const descendants = new Map<ChildProcessWithoutNullStreams, Proven>();
/** The start time of each tracked process itself, once a listing showed it. */
const leaderStarts = new Map<ChildProcessWithoutNullStreams, string>();
/** How often the descendants of the running processes are recorded (one `ps` for all). */
export const TRACK_EVERY_MS = 1000;
/** The first records after a spawn come sooner: a short probe may start a child and exit. */
const EARLY_TRACK_MS = [50, 150, 300, 600];
let tracker: NodeJS.Timeout | undefined;
let recording: Promise<void> | undefined;

/** Brings the record of every running tracked process up to date with one listing. */
function recordTrees(): Promise<void> {
  recording ??= (async () => {
    if (descendants.size === 0) return;
    const table = await processTable();
    if (!table.has(process.pid)) return; // ps failed: keep what is known, prune nothing
    for (const [child, known] of descendants) {
      const previous = JSON.stringify([...known]);
      // gone, or reused by another process since: no longer ours
      for (const [p, start] of known) if (table.get(p)?.start !== start) known.delete(p);
      if (child.pid === undefined || exited(child)) continue;
      const own = table.get(child.pid)?.start;
      if (own !== undefined && !leaderStarts.has(child)) leaderStarts.set(child, own);
      if (!own || own !== leaderStarts.get(child)) continue;
      for (const [p, start] of provenTree(table, child.pid))
        if (p !== child.pid) known.set(p, start);
      if (previous !== JSON.stringify([...known])) {
        try {
          observers.get(child)?.([[child.pid, own], ...known]);
        } catch {
          // A failed journal update revokes this tree. Continue tracking the other trees.
          observers.delete(child);
        }
      }
    }
  })().finally(() => {
    recording = undefined;
  });
  return recording;
}

function track(child: ChildProcessWithoutNullStreams): void {
  descendants.set(child, new Map());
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
 * The recorded descendants of `child` still running as the very processes recorded (same start
 * time), with what they started since. Nothing else is ever named: a pid reused by an unrelated
 * process has another start time.
 */
function recordedIn(table: ProcessTable, child: ChildProcessWithoutNullStreams): Proven {
  const out: Proven = new Map();
  for (const [p, start] of descendants.get(child) ?? new Map<number, string>()) {
    if (table.get(p)?.start !== start) continue;
    for (const [q, s] of provenTree(table, p)) out.set(q, s);
  }
  return out;
}

/**
 * Test seams: the record of a process, and a recording pass. `recordNow` runs a pass whose
 * listing is taken after the call: a pass already in flight (the tracker's) has a listing from
 * before it, which would not show what the caller just changed.
 */
export const processRecordForTests = {
  recorded: (child: ChildProcessWithoutNullStreams): Proven =>
    new Map(descendants.get(child) ?? []),
  record: (child: ChildProcessWithoutNullStreams, pid: number, start: string): void => {
    descendants.get(child)?.set(pid, start);
  },
  recordNow: async (): Promise<void> => {
    await recording;
    await recordTrees();
  },
  startOf: async (pid: number): Promise<string | undefined> =>
    (await processTable()).get(pid)?.start,
  exitHook: (): void => killRecordedSync(),
};

/**
 * The exit hook's kill, synchronous: every live agent's tree and every recorded descendant that
 * is still the process recorded, SIGKILL (proven by one listing).
 */
function killRecordedSync(): void {
  const table = processTableSync();
  const pids = new Set<number>();
  for (const child of running) {
    if (child.pid === undefined || exited(child)) continue;
    for (const p of treeIn(table, child.pid)) pids.add(p);
  }
  for (const child of descendants.keys())
    for (const p of recordedIn(table, child).keys()) pids.add(p);
  for (const g of groups.values()) {
    if (groupMembers(table, g).length) signal([-g.pgid], "SIGKILL");
  }
  signal([...pids], "SIGKILL");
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
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface AgentGroup {
  pgid: number;
  start: string;
}
const groups = new Map<Child, AgentGroup>();
// No part of the executable path or arguments is parsed as shell syntax.
// The watcher has no protocol descriptors. Only this daemon holds the other end
// of fd 4, so a hard crash also stops the private group without another boot.
const GATE = `
printf g >&5 || exit 125
exec 5>&-
IFS= read -r ready <&3 && [ "$ready" = go ] || exit 125
exec 3<&-
( IFS= read -r ignored <&4; kill -KILL 0 ) </dev/null >/dev/null 2>&1 &
exec 4<&-
exec "$@"
`;

const PERL = "/usr/bin/perl";
const PYTHON = "/usr/bin/python3";
type Helper = typeof PERL | typeof PYTHON;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export class MissingLaunchHelper extends Error {}

export function selectGroupHelper(platform: NodeJS.Platform, available = executable): Helper {
  if (available(PERL)) return PERL;
  if (platform === "linux" && available(PYTHON)) return PYTHON;
  throw new MissingLaunchHelper(
    platform === "linux"
      ? "Missing local agent launch helper. Install Perl at /usr/bin/perl or Python 3 at /usr/bin/python3."
      : "Missing local agent launch helper. This machine needs Perl at /usr/bin/perl.",
  );
}

// Node's detached option creates a session. Change only the group, then replace
// the helper with the gate in the same process. Never evaluate arguments as code.
function groupArgs(helper: Helper): string[] {
  return helper === PERL
    ? [
        "-MPOSIX",
        "-e",
        "POSIX::setpgid(0,0) or die; getpgrp() == $$ or die; exec { $ARGV[0] } @ARGV or die;",
        "--",
      ]
    : ["-I", "-S", "-c", "import os,sys; os.setpgid(0,0); os.execv(sys.argv[1],sys.argv[1:])"];
}

const launches = new WeakMap<Child, Promise<void>>();

// The gate signals on its own pipe only after setpgid and exec. A lost
// handshake, a revoked admission or a failed journal write must close fd 3.
async function releaseGate(child: Child, record: (proc: Child) => void): Promise<void> {
  const ready = child.stdio.at(5) as Readable;
  const gate = child.stdio[3] as Writable;
  gate.on("error", () => undefined);
  const timeout = setTimeout(() => ready.destroy(Error("Agent launch helper timed out.")), 10000);
  try {
    for await (const chunk of ready) {
      if (String(chunk) !== "g" || exited(child)) break;
      record(child);
      gate.end("go\n");
      return;
    }
    throw Error("The launch helper could not create the agent process group.");
  } catch (error) {
    gate.destroy();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function gateOptions(env: Env) {
  const clean: Env = {};
  const restore: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      key.startsWith("PERL") ||
      key.startsWith("PYTHON") ||
      key.startsWith("BASH_FUNC_") ||
      key === "ENV" ||
      key === "BASH_ENV"
    )
      restore.push(`${key}=${value}`);
    else clean[key] = value;
  }
  return { env: clean, argv: restore.length ? ["/usr/bin/env", ...restore] : [] };
}

function spawnGrouped(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
  helper = selectGroupHelper(process.platform),
): Child {
  if (file.includes("=")) throw Error("CLI path cannot contain an equals sign.");
  if (!isAbsolute(file)) throw Error("Expected absolute CLI path.");
  const gate = gateOptions(opts.env);
  return spawn(
    helper,
    [...groupArgs(helper), "/bin/sh", "-c", GATE, "sh", ...gate.argv, file, ...args],
    {
      cwd: opts.cwd,
      env: gate.env,
      detached: false,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
    },
  );
}

export function spawnAgent(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
  record?: (proc: Child) => void,
  helper?: Helper,
): Child {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // the daemon going away takes every agent process tree with it
    process.on("exit", () => killRecordedSync());
  }
  const child: Child = record
    ? spawnGrouped(file, args, opts, helper)
    : spawn(file, args, { ...opts, detached: false, stdio: "pipe" });
  running.add(child);
  track(child);
  child.once("exit", () => {
    running.delete(child);
    // what it started and left behind goes too (a stop already ended the tree: nothing is left)
    if (descendants.has(child)) void sweep(child).catch(() => undefined);
  });
  // a process that could not start, or a signal that could not be sent: never thrown at the daemon
  child.on("error", () => {
    running.delete(child);
    if (child.pid === undefined) descendants.delete(child);
  });
  // a closed pipe must not throw out of the daemon
  child.stdin.on("error", () => undefined);
  if (record && child.pid !== undefined) {
    const lifetime = child.stdio[4] as Writable;
    lifetime.on("error", () => undefined);
    child.once("exit", () => lifetime.destroy());
    const launch = releaseGate(child, record);
    launches.set(child, launch);
    // Direct users may observe exit instead of awaiting spawned().
    void launch.catch(() => undefined);
  }
  return child;
}

/** Resolves once the process is running, or rejects with the reason it could not start. */
export function spawned(child: ChildProcessWithoutNullStreams): Promise<void> {
  const launch = launches.get(child);
  if (launch) return launch;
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

/** Match each saved PID to its original birth time before including its current descendants. */
function survivors(table: ProcessTable, known: Proven): Proven {
  if (!table.has(process.pid)) throw Error("Cannot confirm agent process exit.");
  const left: Proven = new Map();
  for (const [pid, start] of known) {
    if (pid <= 1 || pid === process.pid || table.get(pid)?.start !== start) continue;
    for (const [p, s] of provenTree(table, pid)) left.set(p, s);
  }
  return left;
}

// A living leader with a different birth time proves reuse. Without the leader,
// a surviving member must still belong to the saved session's process group.
function groupMembers(table: ProcessTable, g: AgentGroup) {
  const leader = table.get(g.pgid);
  if (
    g.pgid <= 1 ||
    table.get(process.pid)?.pgid === g.pgid ||
    (leader && (leader.start !== g.start || leader.pgid !== g.pgid))
  )
    return [];
  return [...table].filter(([, p]) => p.pgid === g.pgid).map(([pid]) => pid);
}

async function endPids(pids: Proven, graceMs: number, group?: AgentGroup): Promise<void> {
  if (!pids.size && !group) return;
  const until = performance.now() + graceMs;
  let signalled = false;
  for (;;) {
    const table = await processTable();
    pids = survivors(table, pids);
    const members = group ? groupMembers(table, group) : [];
    for (const pid of members) for (const [p, start] of provenTree(table, pid)) pids.set(p, start);
    if (!pids.size) return;
    const force = performance.now() >= until;
    if (!signalled || force) {
      const targets = [...pids.keys()].reverse().filter((p) => !members.includes(p));
      if (group && members.length) targets.push(-group.pgid);
      let uncertain = false;
      for (const pid of targets) {
        try {
          process.kill(pid, force ? "SIGKILL" : "SIGTERM");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") uncertain = true;
        }
      }
      if (uncertain) throw Error("Cannot confirm agent process exit: signal refused.");
    }
    signalled = true;
    if (performance.now() > until + 5000) throw Error("Agent processes have not exited.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
export async function reapRecorded(pids: [number, string][], group?: AgentGroup) {
  await endPids(new Map(pids), 500, group);
}

/** Ends what an exited process left running (its recorded descendants), then forgets it. */
async function sweep(child: ChildProcessWithoutNullStreams, graceMs = 500): Promise<void> {
  if (!descendants.has(child)) return;
  const table = await processTable();
  if (!table.has(process.pid)) throw Error("Cannot verify descendants.");
  const left = recordedIn(table, child);
  descendants.delete(child);
  leaderStarts.delete(child);
  await endPids(left, graceMs, groups.get(child));
  groups.delete(child);
}

/**
 * Ends a process and its descendants: SIGTERM to its live tree and to every recorded descendant
 * that is still the process recorded, then SIGKILL after `graceMs` to what is left of them (and
 * to what they started meanwhile). A process that already exited still has what it left behind
 * ended. Only processes proven to be its descendants are ever signalled. The grace stays under
 * the device's own 2 s between its SIGTERM and SIGKILL of the daemon's group.
 */
export async function killTree(
  child: ChildProcessWithoutNullStreams,
  graceMs = 500,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  observers.delete(child);
  running.delete(child);
  if (exited(child)) return sweep(child, graceMs);
  const table = await processTable();
  if (!table.has(process.pid)) throw Error("Cannot verify agent tree.");
  // the child is not reaped yet (no exit seen), so its pid is still its own; its start time, once
  // recorded, must match too
  const own = leaderStarts.get(child);
  const live = own === undefined || table.get(pid)?.start === own;
  const pids = new Map([...(live ? provenTree(table, pid) : []), ...recordedIn(table, child)]);
  descendants.delete(child);
  leaderStarts.delete(child);
  await endPids(pids, graceMs, groups.get(child));
  groups.delete(child);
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

/** ACP failure detail: retain only the last KiB, never a partial code point. */
function acpStderr(stream: NodeJS.ReadableStream) {
  let bytes = Buffer.alloc(0);
  let clipped = false;
  stream.on("data", (chunk: Buffer) => {
    clipped ||= bytes.length + chunk.length > 1024;
    bytes = Buffer.from(Buffer.concat([bytes, chunk]).subarray(-1024));
  });
  return () => {
    let i = 0;
    while (((bytes[i] ?? 0) & 0xc0) === 0x80) i++;
    // Streaming decode leaves a truncated final code point in the decoder.
    const text = new TextDecoder().decode(bytes.subarray(i), { stream: true });
    // A clipped first word may be the tail of a credential whose marker fell
    // outside the buffer. Discard it before matching the remaining full tokens.
    const safe = clipped
      ? text
          .replace(/^(?:bearer|earer|arer|rer|er|r)?[ \t]+\S+/i, "[redacted]")
          .replace(/^[a-zA-Z0-9_+.=/-]+/, "[redacted]")
      : text;
    return lastLine(safe, 1024)
      .replace(/Bearer\s+[^\s]+/gi, "[redacted]")
      .replace(/(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_.-]+/gi, "[redacted]");
  };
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

/** An RPC rejected because the process closed without answering. */
export class ProcessExited extends Error {}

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
      acpStderr?: boolean;
      onNotification: (method: string, params: Json) => void;
      onRequest: (id: number | string, method: string, params: Json, peer: JsonRpcPeer) => void;
      onClose: (reason: string) => void;
    },
  ) {
    const stderr = handlers.acpStderr ? acpStderr(child.stderr) : tail(child.stderr);
    readLines(child.stdout, (line) => this.onLine(line));
    child.once("close", (code, signal) => {
      const why = stderr() || `exited (${signal ?? `code ${code}`})`;
      this.closedError = new ProcessExited(why);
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

  request<T = Json>(
    method: string,
    params: unknown,
    timeoutMs: number,
    onResult?: (result: unknown) => void,
  ): Promise<T> {
    if (this.closedError !== undefined) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      // Establish protocol boundaries before dispatching the next line of the same chunk.
      this.pending.set(id, {
        resolve: (value) => {
          try {
            onResult?.(value);
            resolve(value as T);
          } catch (error) {
            reject(error);
          }
        },
        reject,
        timer,
      });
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

/** True when `version`'s numeric release is below `min` (`"2.1"`). */
export function olderThan(version: string, min: string): boolean {
  const [a = 0, b = 0, c = 0] = version.split(/[.-]/).map(Number);
  const [x = 0, y = 0, z = 0] = min.split(/[.-]/).map(Number);
  return a < x || (a === x && (b < y || (b === y && c < z)));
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
