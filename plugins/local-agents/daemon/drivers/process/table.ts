import { type ChildProcessWithoutNullStreams, execFile, spawnSync } from "node:child_process";

export type Child = ChildProcessWithoutNullStreams;

/** One process in a `ps` listing: its parent and its start time (as `ps` prints it). */
export interface ProcessInfo {
  pgid: number;
  ppid: number;
  start: string;
}

/** One `ps` listing, by pid. */
export type ProcessTable = Map<number, ProcessInfo>;

/** Processes proven to be ours: pid and the start time they had when seen as ours. */
export type Proven = Map<number, string>;

export interface AgentGroup {
  pgid: number;
  start: string;
}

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
export function processTable(): Promise<ProcessTable> {
  return new Promise((resolve) => {
    execFile("/bin/ps", PS_ARGS, { encoding: "utf8", timeout: 5000, env: PS_ENV }, (err, out) =>
      resolve(parseTable(!err && typeof out === "string" ? out : "")),
    );
  });
}

/** The process table, blocking for the initial durable record and the exit hook. */
export function processTableSync(): ProcessTable {
  const r = spawnSync("/bin/ps", PS_ARGS, { encoding: "utf8", timeout: 5000, env: PS_ENV });
  return parseTable(r.status === 0 ? r.stdout : "");
}

/** `pid` and its descendants in `table` (parents before children). */
export function treeIn(table: ProcessTable, pid: number): number[] {
  if (!table.has(pid)) return [];
  const children = new Map<number, number[]>();
  for (const [c, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), c]);
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    for (const c of children.get(out[i] as number) ?? []) if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** `pid`'s tree in `table`, each with its start time (all of it proven by that one listing). */
export function provenTree(table: ProcessTable, pid: number): Proven {
  const out: Proven = new Map();
  for (const p of treeIn(table, pid)) out.set(p, (table.get(p) as ProcessInfo).start);
  return out;
}

/** `pid` and its descendants, from one `ps` listing (parents before children). */
export function treePids(pid: number): number[] {
  return treeIn(processTableSync(), pid);
}

export const exited = (child: Child): boolean =>
  child.exitCode !== null || child.signalCode !== null;

export const signal = (pids: number[], sig: NodeJS.Signals): void => {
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

// A living leader with a different birth time proves reuse. Without the leader,
// a surviving member must still belong to the saved session's process group.
export function groupMembers(table: ProcessTable, g: AgentGroup): number[] {
  const leader = table.get(g.pgid);
  if (
    g.pgid <= 1 ||
    table.get(process.pid)?.pgid === g.pgid ||
    (leader && (leader.start !== g.start || leader.pgid !== g.pgid))
  )
    return [];
  return [...table].filter(([, p]) => p.pgid === g.pgid).map(([pid]) => pid);
}
