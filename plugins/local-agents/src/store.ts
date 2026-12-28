// The plugin's rows in `plugin_local_agents` (migrations/0001_local_agents.sql): agent
// preferences per device, what each device's daemon last reported (detect, usage, why it could
// not be reached), the background refresh claims, the external conversations this plugin
// serves, and the deletions still owed to a device. Every read and write names the org and the account. Nothing is kept in memory: every
// replica reads the same rows.

import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { type Kysely, sql } from "kysely";
import type { AgentDetection, AgentKind, UsageReport } from "../daemon/protocol.js";
import { DETECT_CLOCK_LEAD_MS, DETECT_MAX_DELAY_MS, detectionTime } from "./mirror.js";

/** The options a person set as an agent's defaults (the plugin page writes them). */
export interface AgentDefaults {
  model?: string;
  effort?: string;
  mode?: string;
}

export interface AddedAgent {
  deviceId: string;
  kind: AgentKind;
  defaults: AgentDefaults;
  showInPicker: boolean;
}

/** Why the device's service could not be reached: the `DeviceAccessError` code and message. */
export interface Blocked {
  code: string;
  message: string;
  /** The machine's reason for a consent refusal (`DeviceAccessError.details.reason`). */
  reason?: string;
  /** Kernel running outcome that a not_running response disproved. */
  stoppedStartAt?: string;
  /** An ambiguous retry cannot disprove a stop. A later running outcome can. */
  retryAt?: number;
}

export interface DeviceState {
  revision: string;
  deviceId: string;
  /** The agents the daemon last detected, null before any report. */
  detect: AgentDetection[] | null;
  /** Observation ordering marker. Null means no validated batch. */
  detectExpiresAt: Date | null;
  blocked: Blocked | null;
}

export interface UsageStamp {
  inventoryAt: string;
  startedAt: string;
}

export function validStamp(stamp: UsageStamp, receivedAt: number) {
  const { inventoryAt, startedAt } = stamp;
  const canonical = (iso: string) =>
    iso.length === 24 && Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso;
  const age = receivedAt - Date.parse(startedAt);
  return (
    canonical(inventoryAt) &&
    canonical(startedAt) &&
    startedAt >= inventoryAt &&
    age >= -DETECT_CLOCK_LEAD_MS &&
    age < DETECT_MAX_DELAY_MS
  );
}

export interface UsageRow {
  inventoryAt: string;
  revision: string;
  deviceId: string;
  kind: AgentKind;
  report: UsageReport;
  /** The short remaining-usage hint for the new conversation page, null when there is none. */
  hint: LocalizedName | null;
  fetchedAt: Date;
}

/** How the daemon starts the conversation's agent. `cwd` null: free mode (the home directory). */
export interface ConversationOptions {
  cwd: string | null;
  model?: string;
  effort?: string;
  mode?: string;
}

export interface ConversationRow {
  orgId: string;
  conversationId: string;
  accountId: string;
  deviceId: string;
  kind: AgentKind;
  options: ConversationOptions;
  /** The daemon took the start. */
  started: boolean;
  /** The daemon epoch of the last event body mirrored into it, null before the first. */
  frameEpoch: string | null;
  /** The id of that body within its epoch, null before the first. */
  lastFrameId: number | null;
}

/** Who a row belongs to. */
export interface Owner {
  orgId: string;
  accountId: string;
}

/** A deleted conversation whose session the device has not removed yet. */
export interface PendingDelete {
  accountId: string;
  deviceId: string;
}

export interface Store {
  addedAgents(o: Owner): Promise<AddedAgent[]>;
  addedAgent(o: Owner, deviceId: string, kind: AgentKind): Promise<AddedAgent | undefined>;
  /** Independent upserts. Neither edit replaces the other column. */
  setShowInPicker(o: Owner, deviceId: string, kind: AgentKind, show: boolean): Promise<void>;
  setDefaults(o: Owner, deviceId: string, kind: AgentKind, defaults: AgentDefaults): Promise<void>;
  deviceStates(o: Owner, deviceIds: string[]): Promise<DeviceState[]>;
  usage(o: Owner, deviceIds: string[]): Promise<UsageRow[]>;
  /**
   * Claims the refresh `what` of the device unless another claim is younger than `guardMs`;
   * true when this call holds it.
   */
  claimRefresh(o: Owner, deviceId: string, what: string, guardMs: number): Promise<boolean>;
  /** The devices among `deviceIds` whose claim `what` is younger than `withinMs`. */
  pendingRefresh(o: Owner, ids: string[], usage: boolean, withinMs: number): Promise<boolean>;
  claimedWithin(o: Owner, deviceIds: string[], what: string, withinMs: number): Promise<string[]>;
  /** When each device's claim `what` was taken (devices without one are absent). */
  claimTimes(o: Owner, deviceIds: string[], what: string): Promise<Map<string, Date>>;
  /** A late reply must never settle a newer start on another replica. */
  finishClaim(
    o: Owner,
    deviceId: string,
    what: string,
    claimedAt: Date,
    block: Blocked | null,
  ): Promise<void>;
  /** Gives a claim up (the refresh it guarded did not happen), so the next read may ask again. */
  releaseClaim(o: Owner, deviceId: string, what: string): Promise<void>;
  saveDetect(
    o: Owner,
    deviceId: string,
    detect: AgentDetection[],
    freshMs: number,
  ): Promise<boolean>;
  /** Ignore errors for an observation another replica already replaced. */
  markStopped(
    o: Owner,
    deviceId: string,
    revision: string | undefined,
    stoppedStartAt: string,
  ): Promise<boolean>;
  invalidateUsage(o: Owner, previous: UsageRow): Promise<void>;
  saveBlocked(o: Owner, deviceId: string, blocked: Blocked | null): Promise<void>;
  saveUsage(
    o: Owner,
    deviceId: string,
    kind: AgentKind,
    report: UsageReport,
    hint: LocalizedName | null,
    stamp: UsageStamp,
  ): Promise<void>;
  conversation(orgId: string, conversationId: string): Promise<ConversationRow | undefined>;
  /** Writes the row unless the conversation has one; returns the row as stored. */
  recordConversation(
    row: Omit<ConversationRow, "started" | "frameEpoch" | "lastFrameId">,
  ): Promise<ConversationRow>;
  markStarted(orgId: string, conversationId: string): Promise<void>;
  /**
   * Records `(epoch, frameId)` as the last body mirrored: within the same epoch only upwards, in
   * another epoch always.
   */
  advanceFrame(
    orgId: string,
    conversationId: string,
    epoch: string,
    frameId: number,
  ): Promise<void>;
  removeConversation(orgId: string, conversationId: string): Promise<void>;
  /** Records that the device still owes the removal of the conversation's session. */
  owePendingDelete(o: Owner, deviceId: string, conversationId: string): Promise<void>;
  /** The owed deletion of a conversation, if any. */
  pendingDelete(orgId: string, conversationId: string): Promise<PendingDelete | undefined>;
  /** The conversations whose deletion the person's device still owes (oldest first, bounded). */
  pendingDeletes(o: Owner, deviceId: string): Promise<string[]>;
  clearPendingDelete(orgId: string, conversationId: string): Promise<void>;
}

/** Owed deletions one device contact delivers at most. */
export const PENDING_DELETES_PER_CONTACT = 20;

const json = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`;

function asDate(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v : new Date(String(v));
}

function defaultsOf(v: unknown): AgentDefaults {
  const d = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const out: AgentDefaults = {};
  for (const k of ["model", "effort", "mode"] as const)
    if (typeof d[k] === "string" && d[k] !== "") out[k] = d[k];
  return out;
}

function conversationOf(r: Record<string, unknown>): ConversationRow {
  const o = (r.options ?? {}) as Record<string, unknown>;
  return {
    orgId: String(r.org_id),
    conversationId: String(r.conversation_id),
    accountId: String(r.account_id),
    deviceId: String(r.device_id),
    kind: r.kind as AgentKind,
    options: {
      cwd: typeof o.cwd === "string" ? o.cwd : null,
      ...defaultsOf(o),
    },
    started: r.started === true,
    frameEpoch:
      r.frame_epoch === null || r.frame_epoch === undefined ? null : String(r.frame_epoch),
    lastFrameId: r.last_frame_id === null ? null : Number(r.last_frame_id),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
type AnyDb = Kysely<any>;
type GetDb = () => AnyDb;

async function queryDeviceStates(
  getDb: GetDb,
  o: Owner,
  deviceIds: string[],
): Promise<DeviceState[]> {
  if (deviceIds.length === 0) return [];
  const rows = await getDb()
    .selectFrom("device_state")
    .select(["device_id", "detect", "detect_expires_at", "blocked"])
    .select(sql<string>`updated_at::text`.as("revision"))
    .where("org_id", "=", o.orgId)
    .where("account_id", "=", o.accountId)
    .where("device_id", "in", deviceIds)
    .execute();
  return rows.map((r) => ({
    deviceId: String(r.device_id),
    revision: r.revision,
    detect: Array.isArray(r.detect) ? (r.detect as AgentDetection[]) : null,
    detectExpiresAt: asDate(r.detect_expires_at),
    blocked: (r.blocked as Blocked | null) ?? null,
  }));
}

async function queryUsageRows(getDb: GetDb, o: Owner, deviceIds: string[]): Promise<UsageRow[]> {
  if (deviceIds.length === 0) return [];
  const rows = await getDb()
    .selectFrom("agent_usage")
    .select(["device_id", "kind", "hint", "fetched_at"])
    .select(sql<string>`report->>'inventoryAt'`.as("inventoryAt"))
    .select(sql<UsageReport>`report - 'inventoryAt' - 'startedAt'`.as("report"))
    .where(sql<boolean>`report ? 'inventoryAt' and not (report ? 'invalidated')`)
    .select(sql<string>`fetched_at::text`.as("revision"))
    .where("org_id", "=", o.orgId)
    .where("account_id", "=", o.accountId)
    .where("device_id", "in", deviceIds)
    .execute();
  return rows.map((r) => ({
    deviceId: String(r.device_id),
    kind: r.kind as AgentKind,
    revision: r.revision,
    report: r.report as UsageReport,
    inventoryAt: r.inventoryAt,
    hint: (r.hint as LocalizedName | null) ?? null,
    fetchedAt: asDate(r.fetched_at) ?? new Date(0),
  }));
}

async function saveDetectBatch(
  getDb: GetDb,
  o: Owner,
  deviceId: string,
  detect: AgentDetection[],
  freshMs: number,
): Promise<boolean> {
  const receivedAt = Date.now();
  const measured = detectionTime(detect, receivedAt);
  if (detect.length && (measured === undefined || receivedAt - measured >= freshMs)) return false;
  const checkedAt = measured === undefined ? null : new Date(measured).toISOString();
  const ceiling = new Date(receivedAt + DETECT_CLOCK_LEAD_MS).toISOString();
  // An empty scan invalidates the previous result. With no device timestamp,
  // its immediate expiry also fences older reports by receipt time.
  let expires =
    checkedAt === null
      ? null
      : sql<Date>`least(now(), ${checkedAt}::timestamptz) + make_interval(secs => ${freshMs / 1000})`;
  if (!detect.length) expires = sql<Date>`${new Date(receivedAt).toISOString()}::timestamptz`;
  // Compare under the conflict lock. All incoming measurements must follow
  // the previous batch. Ignore impossible dates already in the database.
  return getDb()
    .transaction()
    .execute(async (tx) => {
      const saved = await tx
        .insertInto("device_state")
        .values({
          org_id: o.orgId,
          account_id: o.accountId,
          device_id: deviceId,
          detect: json(detect),
          detect_expires_at: expires,
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id"])
            .doUpdateSet({
              detect: json(detect),
              detect_expires_at: expires,
              updated_at: sql`now()`,
            })
            .where(sql<boolean>`
              excluded.detect = '[]'::jsonb or device_state.detect_expires_at is null or (
                excluded.detect_expires_at is not null and
                (device_state.detect <> '[]'::jsonb or device_state.detect_expires_at < ${checkedAt}::timestamptz)
                and not exists (
                  select 1 from jsonb_array_elements(device_state.detect) as item
                  where item->>'checkedAt' between ${checkedAt}::text and ${ceiling}::text
                )
              )
            `),
        )
        .returning("device_id")
        .executeTakeFirst();
      if (!saved) return false;
      // Inventory and quota writers take the device row first. No previous
      // account reading can race past this replacement.
      await tx
        .deleteFrom("agent_usage")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .execute();
      await tx
        .deleteFrom("refresh_claims")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .where(sql<boolean>`what='detect' or what like 'usage-%'`)
        .execute();
      return true;
    });
}

async function saveUsageBatch(
  getDb: GetDb,
  o: Owner,
  deviceId: string,
  kind: AgentKind,
  report: UsageReport,
  hint: LocalizedName | null,
  stamp: UsageStamp,
): Promise<void> {
  await getDb()
    .transaction()
    .execute(async (tx) => {
      const state = await tx
        .selectFrom("device_state")
        .select("detect")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !validStamp(stamp, Date.now()) ||
        !Array.isArray(state?.detect) ||
        !state.detect.some((d) => d.kind === kind && d.checkedAt === stamp.inventoryAt)
      )
        return;
      const values = {
        report: json({ ...report, ...stamp }),
        hint: hint === null ? null : json(hint),
        fetched_at: sql`clock_timestamp()`,
      };
      const saved = await tx
        .insertInto("agent_usage")
        .values({
          org_id: o.orgId,
          account_id: o.accountId,
          device_id: deviceId,
          kind,
          ...values,
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id", "kind"])
            .doUpdateSet(values)
            .where(
              sql<boolean>`coalesce(agent_usage.report->>'startedAt','') < ${stamp.startedAt}`,
            ),
        )
        .returning("kind")
        .executeTakeFirst();
      if (saved) await pgStore(() => tx).releaseClaim(o, deviceId, `usage-${kind}`);
    });
}

async function queryPendingRefresh(
  getDb: GetDb,
  o: Owner,
  ids: string[],
  usage: boolean,
  withinMs: number,
): Promise<boolean> {
  if (!ids.length) return false;
  const row = await getDb()
    .selectFrom("refresh_claims")
    .select("what")
    .where("org_id", "=", o.orgId)
    .where("account_id", "=", o.accountId)
    .where("device_id", "in", ids)
    .where("what", "like", usage ? "usage-%" : "detect")
    .where("claimed_at", ">", sql<Date>`now() - make_interval(secs => ${withinMs / 1000})`)
    .executeTakeFirst();
  return !!row;
}

async function finishRefreshClaim(
  getDb: GetDb,
  o: Owner,
  deviceId: string,
  what: string,
  claimedAt: Date,
  block: Blocked | null,
): Promise<void> {
  await getDb()
    .transaction()
    .execute(async (tx) => {
      // PostgreSQL keeps microseconds, while claimTimes returns JS Dates.
      const released = await tx
        .deleteFrom("refresh_claims")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .where("what", "=", what)
        .where(sql<boolean>`date_trunc('milliseconds',claimed_at)=${claimedAt}`)
        .returning("what")
        .executeTakeFirst();
      if (released) await pgStore(() => tx).saveBlocked(o, deviceId, block);
    });
}

/** The store over the plugin's schema (`ctx.db`). */
export function pgStore(getDb: GetDb): Store {
  return {
    async addedAgents(o) {
      const rows = await getDb()
        .selectFrom("added_agents")
        .select(["device_id", "kind", "defaults", "show_in_picker"])
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .orderBy("created_at")
        .execute();
      return rows.map((r) => ({
        deviceId: String(r.device_id),
        kind: r.kind as AgentKind,
        showInPicker: r.show_in_picker,
        defaults: defaultsOf(r.defaults),
      }));
    },

    async addedAgent(o, deviceId, kind) {
      const r = await getDb()
        .selectFrom("added_agents")
        .select(["device_id", "kind", "defaults", "show_in_picker"])
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .where("kind", "=", kind)
        .executeTakeFirst();
      return r === undefined
        ? undefined
        : { deviceId, kind, showInPicker: r.show_in_picker, defaults: defaultsOf(r.defaults) };
    },

    async setShowInPicker(o, deviceId, kind, show) {
      await getDb()
        .insertInto("added_agents")
        .values({
          org_id: o.orgId,
          account_id: o.accountId,
          device_id: deviceId,
          kind,
          show_in_picker: show,
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id", "kind"])
            .doUpdateSet({ show_in_picker: show }),
        )
        .execute();
    },
    async setDefaults(o, deviceId, kind, defaults) {
      await getDb()
        .insertInto("added_agents")
        .values({
          org_id: o.orgId,
          account_id: o.accountId,
          device_id: deviceId,
          kind,
          defaults: json(defaults),
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id", "kind"])
            .doUpdateSet({ defaults: json(defaults) }),
        )
        .execute();
    },

    deviceStates: (o, deviceIds) => queryDeviceStates(getDb, o, deviceIds),
    usage: (o, deviceIds) => queryUsageRows(getDb, o, deviceIds),

    async claimRefresh(o, deviceId, what, guardMs) {
      // a row comes back only when inserted, or updated because the old claim is past its guard
      const r = await getDb()
        .insertInto("refresh_claims")
        .values({
          org_id: o.orgId,
          account_id: o.accountId,
          device_id: deviceId,
          what,
          claimed_at: sql`now()`,
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id", "what"])
            .doUpdateSet({ claimed_at: sql`now()` })
            .where(
              "refresh_claims.claimed_at",
              "<",
              sql<Date>`now() - make_interval(secs => ${guardMs / 1000})`,
            ),
        )
        .returning("what")
        .execute();
      return r.length > 0;
    },

    pendingRefresh: (o, ids, usage, withinMs) =>
      queryPendingRefresh(getDb, o, ids, usage, withinMs),
    async claimedWithin(o, deviceIds, what, withinMs) {
      if (deviceIds.length === 0) return [];
      const rows = await getDb()
        .selectFrom("refresh_claims")
        .select("device_id")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "in", deviceIds)
        .where("what", "=", what)
        .where("claimed_at", ">", sql<Date>`now() - make_interval(secs => ${withinMs / 1000})`)
        .execute();
      return rows.map((r) => r.device_id);
    },

    async claimTimes(o, deviceIds, what) {
      if (deviceIds.length === 0) return new Map();
      const rows = await getDb()
        .selectFrom("refresh_claims")
        .select(["device_id", "claimed_at"])
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "in", deviceIds)
        .where("what", "=", what)
        .execute();
      return new Map(rows.map((r) => [r.device_id, new Date(r.claimed_at)]));
    },

    finishClaim: (o, deviceId, what, claimedAt, block) =>
      finishRefreshClaim(getDb, o, deviceId, what, claimedAt, block),

    async releaseClaim(o, deviceId, what) {
      await getDb()
        .deleteFrom("refresh_claims")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .where("what", "=", what)
        .execute();
    },

    saveDetect: (o, deviceId, detect, freshMs) =>
      saveDetectBatch(getDb, o, deviceId, detect, freshMs),

    async markStopped(o, deviceId, revision, stoppedStartAt) {
      const blocked = json({
        code: "not_running",
        stoppedStartAt,
        message: "The local agents service is stopped.",
      });
      const saved = await getDb()
        .insertInto("device_state")
        .values({ org_id: o.orgId, account_id: o.accountId, device_id: deviceId, blocked })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id"])
            .doUpdateSet({
              blocked,
              updated_at: sql`now()`,
            })
            .where(sql<boolean>`device_state.updated_at::text=${revision ?? null}`),
        )
        .returning("device_id")
        .executeTakeFirst();
      return saved !== undefined;
    },
    async invalidateUsage(o, row) {
      await getDb()
        .updateTable("agent_usage")
        .set({
          hint: null,
          report: sql`jsonb_build_object('invalidated', true, 'inventoryAt', report->>'inventoryAt','startedAt',report->>'startedAt')`,
        })
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", row.deviceId)
        .where("kind", "=", row.kind)
        .where(sql<boolean>`fetched_at::text=${row.revision}`)
        .execute();
    },
    async saveBlocked(o, deviceId, blocked) {
      const value = blocked === null ? null : json(blocked);
      await getDb()
        .insertInto("device_state")
        .values({ org_id: o.orgId, account_id: o.accountId, device_id: deviceId, blocked: value })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "device_id"])
            .doUpdateSet({ blocked: value, updated_at: sql`now()` }),
        )
        .execute();
    },

    saveUsage: (o, deviceId, kind, report, hint, stamp) =>
      saveUsageBatch(getDb, o, deviceId, kind, report, hint, stamp),

    async conversation(orgId, conversationId) {
      const r = await getDb()
        .selectFrom("conversations")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .executeTakeFirst();
      return r === undefined ? undefined : conversationOf(r);
    },

    async recordConversation(row) {
      await getDb()
        .insertInto("conversations")
        .values({
          org_id: row.orgId,
          conversation_id: row.conversationId,
          account_id: row.accountId,
          device_id: row.deviceId,
          kind: row.kind,
          options: json(row.options),
        })
        .onConflict((oc) => oc.columns(["org_id", "conversation_id"]).doNothing())
        .execute();
      const stored = await this.conversation(row.orgId, row.conversationId);
      if (stored === undefined) throw new Error("the conversation row was not written");
      return stored;
    },

    async markStarted(orgId, conversationId) {
      await getDb()
        .updateTable("conversations")
        .set({ started: true })
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .execute();
    },

    async advanceFrame(orgId, conversationId, epoch, frameId) {
      await getDb()
        .updateTable("conversations")
        .set({ frame_epoch: epoch, last_frame_id: frameId })
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where((eb) =>
          eb.or([
            eb("frame_epoch", "is", null),
            eb("frame_epoch", "!=", epoch),
            eb("last_frame_id", "is", null),
            eb("last_frame_id", "<", frameId),
          ]),
        )
        .execute();
    },

    async removeConversation(orgId, conversationId) {
      await getDb()
        .deleteFrom("conversations")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .execute();
    },

    async owePendingDelete(o, deviceId, conversationId) {
      await getDb()
        .insertInto("pending_deletes")
        .values({
          org_id: o.orgId,
          conversation_id: conversationId,
          account_id: o.accountId,
          device_id: deviceId,
        })
        .onConflict((oc) => oc.columns(["org_id", "conversation_id"]).doNothing())
        .execute();
    },

    async pendingDelete(orgId, conversationId) {
      const r = await getDb()
        .selectFrom("pending_deletes")
        .select(["account_id", "device_id"])
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .executeTakeFirst();
      return r === undefined
        ? undefined
        : { accountId: String(r.account_id), deviceId: String(r.device_id) };
    },

    async pendingDeletes(o, deviceId) {
      const rows = await getDb()
        .selectFrom("pending_deletes")
        .select("conversation_id")
        .where("org_id", "=", o.orgId)
        .where("account_id", "=", o.accountId)
        .where("device_id", "=", deviceId)
        .orderBy("created_at")
        .limit(PENDING_DELETES_PER_CONTACT)
        .execute();
      return rows.map((r) => String(r.conversation_id));
    },

    async clearPendingDelete(orgId, conversationId) {
      await getDb()
        .deleteFrom("pending_deletes")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .execute();
    },
  };
}
