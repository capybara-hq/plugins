import { endPids } from "./reap.js";
import {
  type AgentGroup,
  type Child,
  exited,
  groupMembers,
  type ProcessTable,
  type Proven,
  processTable,
  processTableSync,
  provenTree,
  signal,
  treeIn,
} from "./table.js";

/** Every agent process this daemon started and has not seen exit. */
const running = new Set<Child>();
/**
 * The descendants seen of each process this daemon started (never the process itself), by pid
 * with their start time, kept until the process is ended or swept: once a process exits, its
 * children belong to launchd and only this record still names them. Every recording pass drops
 * the pids that are gone (or whose start time changed), so the record names only processes seen
 * alive as descendants at most a second ago.
 */
const descendants = new Map<Child, Proven>();
/** The start time of each tracked process itself, once a listing showed it. */
const leaderStarts = new Map<Child, string>();
const groups = new Map<Child, AgentGroup>();
const observers = new WeakMap<Child, (pids: [number, string][]) => void>();

/** How often the descendants of the running processes are recorded (one `ps` for all). */
export const TRACK_EVERY_MS = 1000;
/** The first records after a spawn come sooner: a short probe may start a child and exit. */
const EARLY_TRACK_MS = [50, 150, 300, 600];
let tracker: NodeJS.Timeout | undefined;
let recording: Promise<void> | undefined;

export function recordProcess(child: Child, save: (pids: [number, string][]) => void): void {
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

function notifyTreeObserver(child: Child, leaderPid: number, own: string, known: Proven): void {
  try {
    observers.get(child)?.([[leaderPid, own], ...known]);
  } catch {
    // A failed journal update revokes this tree. Continue tracking the other trees.
    observers.delete(child);
  }
}

function updateTrackedChild(table: ProcessTable, child: Child, known: Proven): void {
  const previous = JSON.stringify([...known]);
  // gone, or reused by another process since: no longer ours
  for (const [p, start] of known) {
    if (table.get(p)?.start !== start) known.delete(p);
  }
  if (child.pid === undefined || exited(child)) return;
  const own = table.get(child.pid)?.start;
  if (own !== undefined && !leaderStarts.has(child)) leaderStarts.set(child, own);
  if (!own || own !== leaderStarts.get(child)) return;
  for (const [p, start] of provenTree(table, child.pid)) {
    if (p !== child.pid) known.set(p, start);
  }
  if (previous !== JSON.stringify([...known])) {
    notifyTreeObserver(child, child.pid, own, known);
  }
}

async function runRecordPass(): Promise<void> {
  if (descendants.size === 0) return;
  const table = await processTable();
  if (!table.has(process.pid)) return; // ps failed: keep what is known, prune nothing
  for (const [child, known] of descendants) updateTrackedChild(table, child, known);
}

/** Brings the record of every running tracked process up to date with one listing. */
function recordTrees(): Promise<void> {
  recording ??= runRecordPass().finally(() => {
    recording = undefined;
  });
  return recording;
}

function track(child: Child): void {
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
function recordedIn(table: ProcessTable, child: Child): Proven {
  const out: Proven = new Map();
  for (const [p, start] of descendants.get(child) ?? new Map<number, string>()) {
    if (table.get(p)?.start !== start) continue;
    for (const [q, s] of provenTree(table, p)) out.set(q, s);
  }
  return out;
}

/** Registers a newly spawned child for live tracking, exit sweep, and error cleanup. */
export function registerChild(child: Child): void {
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
}

/**
 * The exit hook's kill, synchronous: every live agent's tree and every recorded descendant that
 * is still the process recorded, SIGKILL (proven by one listing).
 */
export function killRecordedSync(): void {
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

/**
 * Test seams: the record of a process, and a recording pass. `recordNow` runs a pass whose
 * listing is taken after the call: a pass already in flight (the tracker's) has a listing from
 * before it, which would not show what the caller just changed.
 */
export const processRecordForTests = {
  recorded: (child: Child): Proven => new Map(descendants.get(child) ?? []),
  record: (child: Child, pid: number, start: string): void => {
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

/** Ends what an exited process left running (its recorded descendants), then forgets it. */
async function sweep(child: Child, graceMs = 500): Promise<void> {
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
export async function killTree(child: Child, graceMs = 500): Promise<void> {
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
