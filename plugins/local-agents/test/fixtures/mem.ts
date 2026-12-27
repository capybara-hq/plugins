import type {
  DevicePersonHandle,
  DeviceServiceSpec,
  ExternalEvent,
  LocalizedName,
  PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind, AgentReply, UsageReport } from "../../daemon/protocol.js";
import { DETECT_CLOCK_LEAD_MS, detectionTime } from "../../src/mirror.js";
import type {
  AddedAgent,
  AgentDefaults,
  Blocked,
  ConversationRow,
  DeviceState,
  Owner,
  PendingDelete,
  Store,
  UsageRow,
} from "../../src/store.js";
import { type UsageStamp, validStamp } from "../../src/store.js";

export const ORG = "org-1";
export const ME = "acc-me";
export const OTHER = "acc-other";
export const MAC = "dev-mac";
export const BOX = "dev-box";

// ---- an in-memory store with the semantics of the pg one ----

export class MemStore implements Store {
  added: (AddedAgent & Owner)[] = [];
  states = new Map<string, DeviceState & Owner>();
  usageRows: (UsageRow & Owner)[] = [];
  claims = new Map<string, number>();
  rows = new Map<string, ConversationRow>();
  deletes = new Map<string, PendingDelete & { orgId: string; conversationId: string }>();
  clock = () => Date.now();
  private revision = 0;

  async addedAgents(o: Owner) {
    return this.added
      .filter((a) => a.orgId === o.orgId && a.accountId === o.accountId)
      .map(({ deviceId, kind, showInPicker, defaults }) => ({
        deviceId,
        kind,
        showInPicker,
        defaults,
      }));
  }
  async addedAgent(o: Owner, deviceId: string, kind: AgentKind) {
    return (await this.addedAgents(o)).find((a) => a.deviceId === deviceId && a.kind === kind);
  }
  private preference(o: Owner, deviceId: string, kind: AgentKind) {
    const row = this.added.find(
      (x) =>
        x.orgId === o.orgId &&
        x.accountId === o.accountId &&
        x.deviceId === deviceId &&
        x.kind === kind,
    );
    if (row) return row;
    const created = { ...o, deviceId, kind, showInPicker: true, defaults: {} };
    this.added.push(created);
    return created;
  }
  async setShowInPicker(o: Owner, deviceId: string, kind: AgentKind, show: boolean) {
    this.preference(o, deviceId, kind).showInPicker = show;
  }
  async setDefaults(o: Owner, deviceId: string, kind: AgentKind, defaults: AgentDefaults) {
    this.preference(o, deviceId, kind).defaults = defaults;
  }
  private key(o: Owner, deviceId: string) {
    return `${o.orgId}/${o.accountId}/${deviceId}`;
  }
  async deviceStates(o: Owner, ids: string[]) {
    return ids.flatMap((id) => {
      const s = this.states.get(this.key(o, id));
      return s === undefined ? [] : [s];
    });
  }
  async usage(o: Owner, ids: string[]) {
    return this.usageRows.filter(
      (u) => u.orgId === o.orgId && u.accountId === o.accountId && ids.includes(u.deviceId),
    );
  }
  async claimRefresh(o: Owner, deviceId: string, what: string, guardMs: number) {
    const k = `${this.key(o, deviceId)}/${what}`;
    const at = this.claims.get(k);
    if (at !== undefined && at >= this.clock() - guardMs) return false;
    this.claims.set(k, this.clock());
    return true;
  }
  async pendingRefresh(o: Owner, ids: string[], usage: boolean, withinMs: number) {
    return [...this.claims].some(
      ([key, t]) =>
        t > this.clock() - withinMs &&
        ids.some((id) => key.startsWith(this.key(o, id) + (usage ? "/usage-" : "/detect"))),
    );
  }
  async claimedWithin(o: Owner, deviceIds: string[], what: string, withinMs: number) {
    return deviceIds.filter((id) => {
      const at = this.claims.get(`${this.key(o, id)}/${what}`);
      return at !== undefined && at > this.clock() - withinMs;
    });
  }
  async claimTimes(o: Owner, deviceIds: string[], what: string) {
    const out = new Map<string, Date>();
    for (const id of deviceIds) {
      const at = this.claims.get(`${this.key(o, id)}/${what}`);
      if (at !== undefined) out.set(id, new Date(at));
    }
    return out;
  }
  async finishClaim(
    o: Owner,
    deviceId: string,
    what: string,
    claimedAt: Date,
    block: Blocked | null,
  ) {
    const key = `${this.key(o, deviceId)}/${what}`;
    if (this.claims.get(key) !== claimedAt.getTime()) return;
    this.claims.delete(key);
    await this.saveBlocked(o, deviceId, block);
  }
  async releaseClaim(o: Owner, deviceId: string, what: string) {
    this.claims.delete(`${this.key(o, deviceId)}/${what}`);
  }
  private state(o: Owner, deviceId: string): DeviceState & Owner {
    const k = this.key(o, deviceId);
    const s: DeviceState & Owner = {
      ...o,
      deviceId,
      revision: "",
      detect: null,
      detectExpiresAt: null,
      blocked: null,
      ...this.states.get(k),
    };
    this.states.set(k, s);
    return s;
  }
  private usageStarts = new Map<string, string>();
  private clearReadings(o: Owner, deviceId: string) {
    this.usageRows = this.usageRows.filter(
      (r) => r.orgId !== o.orgId || r.accountId !== o.accountId || r.deviceId !== deviceId,
    );
    const prefix = `${this.key(o, deviceId)}/`;
    for (const key of this.usageStarts.keys())
      if (key.startsWith(prefix)) this.usageStarts.delete(key);
    for (const key of this.claims.keys())
      if (key === `${prefix}detect` || key.startsWith(`${prefix}usage-`)) this.claims.delete(key);
  }
  async saveDetect(o: Owner, deviceId: string, detect: AgentDetection[], freshMs: number) {
    const s = this.state(o, deviceId);
    const receivedAt = this.clock();
    const measured = detectionTime(detect, receivedAt);
    if (detect.length && (measured === undefined || receivedAt - measured >= freshMs)) return false;
    if (!detect.length) {
      s.revision = String(++this.revision);
      this.clearReadings(o, deviceId);
      s.detect = [];
      s.detectExpiresAt = new Date(receivedAt);
      return true;
    }
    if (s.detectExpiresAt) {
      if (measured === undefined) return false;
      if (s.detect?.length === 0 && s.detectExpiresAt.getTime() >= measured) return false;
      if (
        s.detect?.some((d) => {
          const t = Date.parse(d.checkedAt ?? "");
          return t >= measured && t <= receivedAt + DETECT_CLOCK_LEAD_MS;
        })
      )
        return false;
    }
    s.revision = String(++this.revision);
    this.clearReadings(o, deviceId);
    s.detect = detect;
    s.detectExpiresAt =
      measured === undefined ? null : new Date(Math.min(measured, receivedAt) + freshMs);
    return true;
  }
  async markStopped(
    o: Owner,
    deviceId: string,
    revision: string | undefined,
    stoppedStartAt: string,
  ) {
    if (this.states.get(this.key(o, deviceId))?.revision !== revision) return false;
    await this.saveBlocked(o, deviceId, {
      code: "not_running",
      stoppedStartAt,
      message: "Stopped",
    });
    return true;
  }
  async invalidateUsage(o: Owner, row: UsageRow) {
    this.usageRows = this.usageRows.filter(
      (r) =>
        !(
          r.orgId === o.orgId &&
          r.accountId === o.accountId &&
          r.deviceId === row.deviceId &&
          r.kind === row.kind &&
          r.revision === row.revision
        ),
    );
  }
  async saveBlocked(o: Owner, deviceId: string, blocked: Blocked | null) {
    this.state(o, deviceId).revision = String(++this.revision);
    this.state(o, deviceId).blocked = blocked;
  }
  async saveUsage(
    o: Owner,
    deviceId: string,
    kind: AgentKind,
    report: UsageReport,
    hint: LocalizedName | null,
    stamp?: UsageStamp,
  ) {
    const key = `${this.key(o, deviceId)}/${kind}`;
    const inventoryAt =
      this.states.get(this.key(o, deviceId))?.detect?.find((d) => d.kind === kind)?.checkedAt ?? "";
    if (
      stamp &&
      (!validStamp(stamp, this.clock()) ||
        inventoryAt !== stamp.inventoryAt ||
        stamp.startedAt <= (this.usageStarts.get(key) ?? ""))
    )
      return;
    this.usageStarts.set(key, stamp?.startedAt ?? new Date(this.clock()).toISOString());
    await this.releaseClaim(o, deviceId, `usage-${kind}`);
    this.usageRows = this.usageRows.filter(
      (u) =>
        !(
          u.orgId === o.orgId &&
          u.accountId === o.accountId &&
          u.deviceId === deviceId &&
          u.kind === kind
        ),
    );
    this.usageRows.push({
      inventoryAt,
      ...o,
      deviceId,
      kind,
      report,
      hint,
      revision: String(++this.revision),
      fetchedAt: new Date(this.clock()),
    });
  }
  async conversation(orgId: string, id: string) {
    const r = this.rows.get(`${orgId}/${id}`);
    return r === undefined ? undefined : { ...r };
  }
  async recordConversation(row: Omit<ConversationRow, "started" | "frameEpoch" | "lastFrameId">) {
    const k = `${row.orgId}/${row.conversationId}`;
    if (!this.rows.has(k))
      this.rows.set(k, { ...row, started: false, frameEpoch: null, lastFrameId: null });
    return { ...(this.rows.get(k) as ConversationRow) };
  }
  async markStarted(orgId: string, id: string) {
    const r = this.rows.get(`${orgId}/${id}`);
    if (r) r.started = true;
  }
  async advanceFrame(orgId: string, id: string, epoch: string, frameId: number) {
    const r = this.rows.get(`${orgId}/${id}`);
    if (!r) return;
    if (r.frameEpoch !== epoch || r.lastFrameId === null || r.lastFrameId < frameId) {
      r.frameEpoch = epoch;
      r.lastFrameId = frameId;
    }
  }
  async removeConversation(orgId: string, id: string) {
    this.rows.delete(`${orgId}/${id}`);
  }
  async owePendingDelete(o: Owner, deviceId: string, conversationId: string) {
    const k = `${o.orgId}/${conversationId}`;
    if (!this.deletes.has(k))
      this.deletes.set(k, { orgId: o.orgId, conversationId, accountId: o.accountId, deviceId });
  }
  async pendingDelete(orgId: string, conversationId: string) {
    const d = this.deletes.get(`${orgId}/${conversationId}`);
    return d === undefined ? undefined : { accountId: d.accountId, deviceId: d.deviceId };
  }
  async pendingDeletes(o: Owner, deviceId: string) {
    return [...this.deletes.values()]
      .filter((d) => d.orgId === o.orgId && d.accountId === o.accountId && d.deviceId === deviceId)
      .map((d) => d.conversationId);
  }
  async clearPendingDelete(orgId: string, conversationId: string) {
    this.deletes.delete(`${orgId}/${conversationId}`);
  }
}

// ---- a fake ctx ----

export const SPEC: DeviceServiceSpec = {
  name: "agents",
  runtime: "node",
  entry: "daemon.mjs",
  args: [],
  files: { "daemon.mjs": new Uint8Array([1]) },
  host: true,
};

export type Mirrored =
  | { kind: "append"; orgId: string; conversationId: string; events: ExternalEvent[] }
  | { kind: "state"; orgId: string; conversationId: string; state: string }
  | { kind: "text"; orgId: string; conversationId: string; messageId: string; text: string };

export const enc = new TextEncoder();
export const dec = new TextDecoder();

export function fakeCtx() {
  const devices: PersonalDeviceView[] = [
    {
      deviceId: MAC,
      name: "Mac",
      online: true,
      hostServices: true,
      restartingHostServices: [],
      lastSeenAt: null,
      hostServiceStarts: [],
    },
  ];
  const ensured: { person: unknown; deviceId: string; spec: DeviceServiceSpec }[] = [];
  const requests: { person: unknown; deviceId: string; body: Record<string, unknown> }[] = [];
  const mirrored: Mirrored[] = [];
  const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  let ensureError: unknown;
  let ensureWait: Promise<unknown> | undefined;
  /** Whether the host service runs now: `ifRunning` requests are refused `not_running` if not. */
  let running = true;
  const requestOpts: { op: unknown; timeoutMs: number; ifRunning: boolean }[] = [];
  let reply: (body: Record<string, unknown>) => AgentReply | Promise<AgentReply> = () => ({
    ok: true,
  });
  const log = {
    info: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "info", msg, ...(fields && { fields }) }),
    warn: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "warn", msg, ...(fields && { fields }) }),
    error: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "error", msg, ...(fields && { fields }) }),
  };
  const deviceAccess = {
    async personalDevices(args: { orgId: string; accountId: string }) {
      return args.accountId === ME && args.orgId === ORG ? devices : [];
    },
    async ensureHostService(at: unknown, spec: DeviceServiceSpec) {
      const { person, deviceId } = at as { person: unknown; deviceId: string };
      ensured.push({ person, deviceId, spec });
      if (ensureWait !== undefined) await ensureWait;
      if (ensureError !== undefined) throw ensureError;
      running = true;
      return { name: "agents", state: "running" as const, startedAt: "t" } as never;
    },
    async hostRequest(
      at: unknown,
      req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
    ) {
      const { person, deviceId } = at as { person: unknown; deviceId: string };
      const body = JSON.parse(dec.decode(req.body)) as Record<string, unknown>;
      requests.push({ person, deviceId, body });
      requestOpts.push({
        op: body.op,
        timeoutMs: req.timeoutMs,
        ifRunning: req.ifRunning === true,
      });
      if (req.ifRunning === true && !running)
        throw new DeviceAccessError("not_running", "The host service is not running.");
      return enc.encode(JSON.stringify(await reply(body)));
    },
  };
  const conversations = {
    async appendExternal(a: { orgId: string; conversationId: string; events: ExternalEvent[] }) {
      mirrored.push({ kind: "append", ...a });
    },
    async setExternalState(a: { orgId: string; conversationId: string; state: string }) {
      mirrored.push({ kind: "state", ...a });
    },
    async streamExternalText(a: {
      orgId: string;
      conversationId: string;
      messageId: string;
      text: string;
    }) {
      mirrored.push({ kind: "text", ...a });
    },
  };
  return {
    devices,
    ensured,
    requests,
    mirrored,
    logs,
    log,
    deviceAccess,
    conversations,
    requestOpts,
    failEnsure: (e: unknown) => {
      ensureError = e;
    },
    /** Every ensure waits for `p` (undefined: none waits). */
    holdEnsure: (p: Promise<unknown> | undefined) => {
      ensureWait = p;
    },
    /** Whether the host service runs now (a successful ensure sets it). */
    setRunning: (v: boolean) => {
      running = v;
    },
    answer: (fn: typeof reply) => {
      reply = fn;
    },
  };
}

export const person = (): DevicePersonHandle => Object.freeze({ kind: "device-person" as const });

export const detection = (kind: AgentKind, over: Partial<AgentDetection> = {}): AgentDetection => ({
  kind,
  installed: true,
  version: "2.0.0",
  minVersion: "1.0",
  outdated: false,
  loggedIn: true,
  models: [{ id: `${kind}-big`, label: `${kind} big` }],
  efforts: ["low", "high"],
  modes: [{ id: kind === "claude" ? "manual" : "default", label: "Default" }],
  ...over,
});
