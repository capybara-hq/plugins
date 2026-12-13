import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Deadline, ServiceAdmission, TreeStop } from "@capybara-hq/plugin-sdk";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT, parseTreeStop } from "@capybara-hq/plugin-sdk";
import { type AgentGroup, reapRecorded } from "./drivers/process.js";
import type { TreeEnded } from "./events.js";

interface TreeRecord {
  work: TreeStop;
  stopped: boolean;
  launching?: boolean;
  conversationId?: string;
  group?: AgentGroup;
  reason?: TreeEnded["payload"]["reason"];
  deadline?: Deadline;
  processes: [number, string][];
}

export const targetOf = ({ service, placementId, treeId }: TreeStop): TreeStop => ({
  service,
  placementId,
  treeId,
});
export function sameTree(a: TreeStop, b: TreeStop) {
  return a.treeId === b.treeId && a.placementId === b.placementId && a.service === b.service;
}

/** Keep terminal records outside the session so deleting a conversation cannot reopen a tree. */
export class TreeStore {
  private readonly dir: string;
  private bucket: string | undefined;
  private count = 0;
  private sealed = false;
  private retry?: NodeJS.Timeout;
  private closed = false;
  private readonly pending = new Set<string>();
  private readonly reconciling = new Map<string, Promise<void>>();
  constructor(
    private readonly state: string,
    private readonly placement: string | undefined,
    private readonly notify: (
      conversationId: string,
      event: TreeEnded,
    ) => Promise<void> = async () => {},
    private readonly log: (message: string) => void = () => {},
  ) {
    if (placement && !/^[A-Za-z0-9_-]{1,128}$/.test(placement)) this.placement = undefined;
    this.dir = join(state, "trees");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const marker = join(state, "placement.json");
    if (existsSync(marker)) {
      const saved = JSON.parse(readFileSync(marker, "utf8"));
      if (typeof saved.id !== "string" || typeof saved.sealed !== "boolean")
        throw Error("Invalid placement journal.");
      this.bucket = saved.id;
      this.sealed = saved.sealed;
    } else if (this.placement && !readdirSync(this.dir).length) this.install(this.placement);
    this.count = readdirSync(this.dir).filter((f) => f.endsWith(".json")).length;
    if (this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT && this.bucket) this.seal();
  }
  private atomic(file: string, value: unknown, dir: string) {
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600, flush: true });
    renameSync(`${file}.tmp`, file);
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  private install(id: string, sealed = false) {
    this.atomic(join(this.state, "placement.json"), { id, sealed }, this.state);
    this.bucket = id;
    this.sealed = sealed;
  }
  private seal() {
    if (this.bucket && !this.sealed) this.install(this.bucket, true);
  }
  require(work: TreeStop) {
    if (
      !this.placement ||
      this.placement !== this.bucket ||
      work.placementId !== this.placement ||
      work.service !== "local-agents.agents"
    )
      throw Error("No matching supervisor placement.");
  }
  private path(work: TreeStop) {
    const key = JSON.stringify(targetOf(work));
    return join(this.dir, `${createHash("sha256").update(key).digest("hex")}.json`);
  }
  private read(work: TreeStop): TreeRecord | undefined {
    const file = this.path(work);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const r = JSON.parse(raw) as TreeRecord;
    if (
      !sameTree(parseTreeStop(r.work), work) ||
      typeof r.stopped !== "boolean" ||
      (r.reason !== undefined &&
        !["failed", "expired", "interrupted", "exited"].includes(r.reason)) ||
      !Array.isArray(r.processes) ||
      !r.processes.every(
        (p) =>
          Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] > 1 && typeof p[1] === "string",
      ) ||
      (r.group &&
        (!Number.isSafeInteger(r.group.pgid) ||
          r.group.pgid <= 1 ||
          r.group.pgid !== r.processes[0]?.[0] ||
          r.group.start !== r.processes[0]?.[1]))
    )
      throw Error("Invalid tree record.");
    return r;
  }
  private save(r: TreeRecord) {
    this.atomic(this.path(r.work), r, this.dir);
  }
  private reserve(r: TreeRecord) {
    if (this.sealed || this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT)
      throw Error("The local agent service is restarting.");
    this.save(r);
    this.count++;
    if (this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT) this.seal();
  }
  claim(a: ServiceAdmission) {
    this.require(a);
    if (this.read(a)) throw Error("This tree has already been used.");
    this.reserve({
      work: targetOf(a),
      conversationId: a.conversationId,
      stopped: false,
      launching: true,
      processes: [],
      ...(a.deadline && { deadline: a.deadline }),
    });
  }
  update(
    work: TreeStop,
    change: { deadline: Deadline } | { processes: [number, string][]; group?: AgentGroup },
  ) {
    this.require(work);
    const r = this.read(work);
    if (!r || r.stopped) throw Error("Tree is not live.");
    this.save({ ...r, ...change, ...("processes" in change && { launching: false }) });
  }
  fence(work: TreeStop, reason: TreeEnded["payload"]["reason"] = "interrupted") {
    this.require(work);
    const r = this.read(work);
    if (!r) {
      if (!this.sealed) this.reserve({ work: targetOf(work), stopped: true, processes: [] });
    } else if (!r.stopped) this.save({ ...r, stopped: true, reason });
  }
  async confirm(work: TreeStop) {
    const r = this.read(work);
    if (!r && this.sealed) return;
    if (!r?.stopped) throw Error("Missing terminal fence.");
    if (r.processes.length) {
      await reapRecorded(r.processes, r.group);
      // A concurrent stop may already have confirmed and published this tree.
      if (!this.read(work)?.processes.length) return;
      const { group, ...rest } = r;
      this.save({ ...rest, processes: [] });
    }
  }
  finish(work: TreeStop) {
    const file = this.path(work);
    const running = this.reconciling.get(file);
    if (running) return running;
    const done = (async () => {
      const r = this.read(work);
      if (!r?.reason) return;
      if (!r.stopped || r.processes.length) throw Error("Exit has not been confirmed.");
      if (!r.conversationId) throw Error("Missing tree conversation.");
      await this.notify(r.conversationId, {
        type: "tree_ended",
        payload: { ...targetOf(work), reason: r.reason },
      });
      this.save({ work: r.work, stopped: true, processes: [] });
    })().finally(() => this.reconciling.delete(file));
    this.reconciling.set(file, done);
    return done;
  }
  close() {
    this.closed = true;
    clearTimeout(this.retry);
  }
  async recover() {
    for (const file of readdirSync(this.dir))
      if (file.endsWith(".json")) this.pending.add(join(this.dir, file));
    await this.reconcile();
  }
  private async reconcile() {
    for (const file of this.pending) {
      if (this.closed) return;
      try {
        const work = parseTreeStop(JSON.parse(readFileSync(file, "utf8")).work);
        if (this.path(work) !== file || work.placementId !== this.bucket)
          throw Error("Invalid journal key.");
        const r = this.read(work);
        if (!r) throw Error("Missing record.");
        if (r.stopped && !r.reason && !r.processes.length) {
          this.pending.delete(file);
          continue;
        }
        if (!r.stopped) this.save({ ...r, stopped: true, reason: "interrupted" });
        await this.confirm(work);
        await this.finish(work);
        this.pending.delete(file);
      } catch {
        this.log("Agent tree cleanup remains unconfirmed. Retrying in the background.");
      }
    }
    if (this.closed) return;
    if (this.pending.size) {
      this.retry = setTimeout(
        () => void this.reconcile().catch(() => this.log("Placement recovery failed.")),
        5000,
      );
      this.retry.unref();
    } else if (this.placement && this.bucket !== this.placement) {
      // Only the supervisor installs a new, non-reusable placement. Retire the entire
      // previous directory before accepting any new work. No requests can rotate it.
      const retired = join(this.state, "retired-trees");
      rmSync(retired, { recursive: true, force: true });
      renameSync(this.dir, retired);
      mkdirSync(this.dir, { mode: 0o700 });
      this.install(this.placement);
      this.count = 0;
      rmSync(retired, { recursive: true, force: true });
    }
  }
}

/** A duration starts when the envelope arrives, even if its body or dispatch is delayed. */
export class Expiry {
  private readonly until: number;
  constructor(
    readonly deadline: Deadline,
    receipt: number,
  ) {
    this.until = receipt + deadline.remainingMs;
    this.check();
  }
  left() {
    return Math.min(this.deadline.expiresAt - Date.now(), this.until - performance.now());
  }
  check() {
    if (!(this.left() > 0)) throw Error("Tree deadline expired.");
  }
}
