import {
  type AgentGroup,
  groupMembers,
  type ProcessTable,
  type Proven,
  processTable,
  provenTree,
} from "./table.js";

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

/** Collects surviving recorded PIDs plus any living members of `group` and their descendants. */
function collectRemaining(
  table: ProcessTable,
  known: Proven,
  group?: AgentGroup,
): { pids: Proven; members: number[] } {
  const pids = survivors(table, known);
  const members = group ? groupMembers(table, group) : [];
  for (const pid of members) {
    for (const [p, start] of provenTree(table, pid)) pids.set(p, start);
  }
  return { pids, members };
}

/** Builds signal targets (descendants before parents, plus the negative pgid for group members). */
function buildSignalTargets(pids: Proven, members: number[], group?: AgentGroup): number[] {
  const targets = [...pids.keys()].reverse().filter((p) => !members.includes(p));
  if (group && members.length) targets.push(-group.pgid);
  return targets;
}

/** Sends `sig` to every target; throws if any signal failed for a reason other than ESRCH. */
function sendSignalBatch(targets: number[], sig: NodeJS.Signals): void {
  let uncertain = false;
  for (const pid of targets) {
    try {
      process.kill(pid, sig);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") uncertain = true;
    }
  }
  if (uncertain) throw Error("Cannot confirm agent process exit: signal refused.");
}

export async function endPids(pids: Proven, graceMs: number, group?: AgentGroup): Promise<void> {
  if (!pids.size && !group) return;
  const until = performance.now() + graceMs;
  let signalled = false;
  for (;;) {
    const table = await processTable();
    const remaining = collectRemaining(table, pids, group);
    pids = remaining.pids;
    if (!pids.size) return;
    const force = performance.now() >= until;
    if (!signalled || force) {
      const targets = buildSignalTargets(pids, remaining.members, group);
      sendSignalBatch(targets, force ? "SIGKILL" : "SIGTERM");
    }
    signalled = true;
    if (performance.now() > until + 5000) throw Error("Agent processes have not exited.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function reapRecorded(pids: [number, string][], group?: AgentGroup): Promise<void> {
  await endPids(new Map(pids), 500, group);
}
