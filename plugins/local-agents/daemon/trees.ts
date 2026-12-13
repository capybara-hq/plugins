import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Deadline, ServiceAdmission, TreeStop } from "@capybara-hq/plugin-sdk";
import { reapRecorded } from "./drivers/process.js";

interface TreeRecord {
  work: TreeStop;
  stopped: boolean;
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
  constructor(state: string) {
    this.dir = join(state, "trees");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  private path(id: string) {
    return join(this.dir, `${createHash("sha256").update(id).digest("hex")}.json`);
  }
  private read(work: TreeStop): TreeRecord | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.path(work.treeId), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const record = JSON.parse(raw) as TreeRecord;
    if (!sameTree(record.work, work)) throw Error("Tree placement mismatch.");
    return record;
  }
  private save(r: TreeRecord) {
    const path = this.path(r.work.treeId);
    writeFileSync(`${path}.tmp`, JSON.stringify(r), { mode: 0o600, flush: true });
    renameSync(`${path}.tmp`, path);
    const dir = openSync(this.dir, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
  assertUnused(a: ServiceAdmission) {
    if (this.read(a)) throw Error("This tree has already been used.");
  }
  claim(a: ServiceAdmission) {
    this.assertUnused(a);
    this.save({
      work: targetOf(a),
      stopped: false,
      processes: [],
      ...(a.deadline && { deadline: a.deadline }),
    });
  }
  update(work: TreeStop, change: { deadline: Deadline } | { processes: [number, string][] }) {
    const current = this.read(work);
    if (!current || current.stopped) throw Error("Tree is not live.");
    this.save({ ...current, ...change });
  }
  fence(work: TreeStop) {
    const r = this.read(work);
    if (!r?.stopped)
      this.save({ work: targetOf(work), stopped: true, processes: r?.processes ?? [] });
  }
  async confirm(work: TreeStop) {
    const r = this.read(work);
    if (!r?.stopped) throw Error("Missing terminal fence.");
    if (r.processes.length) {
      await reapRecorded(r.processes);
      this.save({ ...r, processes: [] });
    }
  }
  async recover() {
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith(".json")) continue;
      const r = JSON.parse(readFileSync(join(this.dir, file), "utf8")) as TreeRecord;
      if (this.path(r.work.treeId) !== join(this.dir, file)) throw Error("Invalid tree record.");
      this.fence(r.work);
      await this.confirm(r.work);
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
