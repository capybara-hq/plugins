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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Deadline, ServiceAdmission, TreeStop } from "@capybara-hq/plugin-sdk";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT, parseTreeStop } from "@capybara-hq/plugin-sdk";
import { type AgentGroup, reapRecorded } from "./drivers/process.js";
import type { TreeEnded } from "./events.js";
import type { RestartReason } from "./protocol.js";
export class ServiceRestarting extends Error {
  constructor(readonly reason: RestartReason) {
    super("Restarting the local agent service…");
  }
}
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
const CLEANUP_LIMIT = 4096;
export class TreeStore {
  private readonly debts: string;
  private readonly pending = new Map<string, string | undefined>();
  private paused = false;
  private markerDamaged = false;
  private readonly dir: string;
  private bucket: string | undefined;
  private count = 0;
  private sealed = false;
  private retry?: NodeJS.Timeout;
  private closed = false;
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
    this.debts = join(state, "cleanup");
    mkdirSync(this.debts, { recursive: true, mode: 0o700 });
    this.dir = join(state, "trees");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const marker = join(state, "placement.json");
    if (existsSync(marker)) {
      const raw = readFileSync(marker, "utf8");
      try {
        const saved = JSON.parse(raw);
        if (
          typeof saved?.id !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(saved.id) ||
          typeof saved.sealed !== "boolean"
        )
          throw Error("Invalid placement journal.");
        this.bucket = saved.id;
        this.sealed = saved.sealed;
      } catch {
        this.atomic(`${marker}.bad`, { raw }, this.state);
        this.markerDamaged = true;
      }
    } else if (readdirSync(this.dir).length || existsSync(`${marker}.bad`))
      this.markerDamaged = true;
    if (this.markerDamaged)
      this.log("Placement journal damaged. Sealing this placement until replacement.");
    if (!this.bucket && this.placement) this.install(this.placement, this.markerDamaged);
    this.count = this.slots();
    if (this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT && this.bucket) this.seal();
  }
  private slots() {
    return readdirSync(this.dir).filter((f) => f.endsWith(".json") || f.endsWith(".bad")).length;
  }
  private atomic(file: string, value: unknown, dir: string) {
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600, flush: true });
    renameSync(`${file}.tmp`, file);
    this.syncDirectory(dir);
  }
  private syncDirectory(dir: string) {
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
  validate(work: TreeStop) {
    if (
      !this.placement ||
      work.placementId !== this.placement ||
      work.service !== "local-agents.agents"
    )
      throw Error("No matching supervisor placement.");
  }
  require(work: TreeStop) {
    this.validate(work);
    if (this.bucket !== this.placement) throw Error("Placement recovery incomplete.");
  }
  private path(work: TreeStop, dir = this.dir) {
    const hash = createHash("sha256")
      .update(JSON.stringify(targetOf(work)))
      .digest("hex");
    return join(dir, `${hash}.json`);
  }
  private read(work: TreeStop, dir = this.dir): TreeRecord | undefined {
    const file = this.path(work, dir);
    // A quarantined pre-placement journal was keyed by treeId alone.
    const legacy = createHash("sha256").update(work.treeId).digest("hex");
    if (existsSync(`${file}.bad`) || existsSync(join(dir, `${legacy}.json.bad`)))
      throw Error("Quarantined tree record.");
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
      ((!r.stopped || r.reason !== undefined || r.processes?.length) &&
        (typeof r.conversationId !== "string" || !r.conversationId)) ||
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
  private save(r: TreeRecord, dir = this.dir) {
    this.atomic(this.path(r.work, dir), r, dir);
  }
  private reserve(r: TreeRecord) {
    if (this.sealed || this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT)
      throw new ServiceRestarting("placement_sealed");
    try {
      this.save(r);
    } catch (e) {
      this.count = this.slots();
      throw e;
    }
    this.count++;
    if (this.count >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT) this.seal();
  }
  async unused(a: ServiceAdmission) {
    this.validate(a);
    if (this.bucket !== this.placement) return;
    const old = this.read(a);
    if (old) {
      if (!old.stopped || old.processes.length) throw Error("Tree already in use.");
      if (old.reason) await this.finish(a);
      return;
    }
    if (this.sealed) return;
    this.reserve({
      work: targetOf(a),
      stopped: true,
      conversationId: a.conversationId,
      reason: "interrupted",
      processes: [],
    });
    await this.finish(a);
  }
  claim(a: ServiceAdmission) {
    this.validate(a);
    if (this.bucket === this.placement && this.read(a))
      throw Error("This tree has already been used.");
    if (
      this.paused ||
      this.bucket !== this.placement ||
      [...this.pending.values()].includes(a.conversationId)
    )
      throw new ServiceRestarting("reconciliation_pending");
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
  async confirm(work: TreeStop, dir = this.dir) {
    const r = this.read(work, dir);
    if (!r && this.sealed) return;
    if (!r?.stopped) throw Error("Missing terminal fence.");
    if (r.processes.length) {
      await reapRecorded(r.processes, r.group);
      // A concurrent stop may already have confirmed and published this tree.
      if (!this.read(work, dir)?.processes.length) return;
      const { group, ...rest } = r;
      this.save({ ...rest, processes: [] }, dir);
    }
  }
  finish(work: TreeStop, dir = this.dir) {
    const file = this.path(work, dir);
    const running = this.reconciling.get(file);
    if (running) return running;
    const done = (async () => {
      const r = this.read(work, dir);
      if (!r?.reason) return;
      if (!r.stopped || r.processes.length) throw Error("Exit has not been confirmed.");
      if (!r.conversationId) throw Error("Missing tree conversation.");
      await this.notify(r.conversationId, {
        type: "tree_ended",
        payload: { ...targetOf(work), reason: r.reason },
      });
      this.save({ work: r.work, stopped: true, processes: [] }, dir);
      this.pending.delete(file);
    })().finally(() => this.reconciling.delete(file));
    this.reconciling.set(file, done);
    return done;
  }
  close() {
    this.closed = true;
    clearTimeout(this.retry);
  }
  async recover() {
    for (const dir of [this.debts, this.dir]) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const file = join(dir, name);
        let r: TreeRecord | undefined;
        try {
          const work = parseTreeStop(JSON.parse(readFileSync(file, "utf8")).work);
          if (this.path(work, dir) !== file) throw Error("Wrong tree key.");
          r = this.read(work, dir);
          if (!r || (dir === this.debts && !r.stopped)) throw Error("Missing fence.");
        } catch (e) {
          // Do not quarantine a transient I/O error or treat missing evidence as success.
          if ((e as NodeJS.ErrnoException).code) throw e;
          renameSync(file, `${file}.bad`);
          this.log("Invalid tree record quarantined. Its identity remains blocked.");
          continue;
        }
        if (r.stopped && !r.reason && !r.processes.length) {
          if (dir === this.debts) unlinkSync(file);
          continue;
        }
        if (!r.stopped) this.save({ ...r, stopped: true, reason: "interrupted" }, dir);
        this.pending.set(file, r.conversationId);
      }
    }
    await this.reconcile();
  }
  private async reconcile() {
    if (this.closed) return;
    try {
      let failed = 0;
      for (const file of this.pending.keys()) {
        if (this.closed) return;
        const dir = file.startsWith(`${this.debts}/`) ? this.debts : this.dir;
        try {
          const work = parseTreeStop(JSON.parse(readFileSync(file, "utf8")).work);
          await this.confirm(work, dir);
          await this.finish(work, dir);
          if (dir === this.debts) unlinkSync(file);
          this.pending.delete(file);
        } catch {
          failed++;
        }
      }
      if (failed)
        this.log(
          `Agent tree cleanup remains unconfirmed for ${failed} trees. Retrying in the background.`,
        );
      if (!this.closed && this.placement && this.bucket !== this.placement)
        this.rotate(this.placement);
    } finally {
      if (!this.closed && (this.pending.size || this.paused)) {
        this.retry = setTimeout(
          () => void this.reconcile().catch(() => this.log("Placement recovery failed.")),
          5000,
        );
        this.retry.unref();
      }
    }
  }
  private rotate(next: string) {
    const transfer = [...this.pending.keys()].filter((file) => file.startsWith(`${this.dir}/`));
    const occupied = readdirSync(this.debts).filter(
      (f) => f.endsWith(".json") || f.endsWith(".bad"),
    ).length;
    if (occupied >= CLEANUP_LIMIT || occupied + transfer.length > CLEANUP_LIMIT) {
      this.paused = true;
      this.log(
        `Placement rotation paused: ${occupied} cleanup slots occupied, ${transfer.length} unresolved trees waiting.`,
      );
      return;
    }
    // The supervisor has retired this placement. Move only fenced obligations,
    // keeping their full identity and process evidence until exit is confirmed.
    for (const file of transfer) {
      const r = JSON.parse(readFileSync(file, "utf8")) as TreeRecord;
      if (!r.stopped) throw Error("Cannot retire an unfenced tree.");
      const dest = this.path(r.work, this.debts);
      if (existsSync(dest)) throw Error("Conflicting cleanup record.");
      renameSync(file, dest);
      this.pending.delete(file);
      this.pending.set(dest, r.conversationId);
    }
    if (transfer.length) {
      this.syncDirectory(this.debts);
      this.syncDirectory(this.dir);
    }
    const retired = join(this.state, "retired-trees");
    rmSync(retired, { recursive: true, force: true });
    renameSync(this.dir, retired);
    mkdirSync(this.dir, { mode: 0o700 });
    this.install(next);
    this.count = 0;
    this.paused = false;
    rmSync(retired, { recursive: true, force: true });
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
