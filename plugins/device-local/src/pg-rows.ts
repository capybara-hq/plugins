import { type MachineConsent, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import type { DeviceFeature } from "@capybara-hq/plugin-sdk/device-protocol";
import { type Kysely, sql, type Transaction } from "kysely";
import {
  type Binding,
  type Connection,
  ConnectionOrganizationMismatch,
  type DeviceRows,
  type DeviceState,
} from "./store.js";

// biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
type Db = Kysely<any> | Transaction<any>;
type Row = Record<string, unknown>;

const KNOWN_FEATURES: Readonly<Record<DeviceFeature, true>> = Object.freeze({
  networkReport: true,
  projects: true,
  hostServices: true,
});

/**
 * The known features of a stored `features` column, in the order stored, each once; anything
 * else (a feature an older plugin version stored that the protocol no longer has) is dropped.
 */
export function storedFeatures(raw: unknown): DeviceFeature[] {
  if (!Array.isArray(raw)) return [];
  const out: DeviceFeature[] = [];
  for (const f of raw)
    if (typeof f === "string" && Object.hasOwn(KNOWN_FEATURES, f)) {
      const feature = f as DeviceFeature;
      if (!out.includes(feature)) out.push(feature);
    }
  return out;
}

/** Values a json column gives back: pg parses jsonb itself, a string is parsed here. */
const json = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);

function tokenOf(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const t = Number(v);
  return Number.isSafeInteger(t) && t >= 0 ? t : undefined;
}

function bindingStatusOf(r: Row): Binding["status"] {
  if (r.binding_id !== "protocol-10" || r.unattested === true) return "retired";
  if (r.destroying === true) return "destroying";
  if (r.status === "installed") return "active";
  return "pending";
}

function bindingOf(r: Row | undefined): Binding | null {
  if (!r) return null;
  const fenceToken = tokenOf(r.fence_token);
  return {
    deviceId: String(r.device_id),
    generation: String(r.generation),
    status: bindingStatusOf(r),
    ...(fenceToken !== undefined && { fenceToken }),
  };
}

export const storedConsent = (connectionId: string, consent: MachineConsent) =>
  JSON.stringify({ connectionId, consent });

/**
 * The stored consent of the row's connection, or null: none stored (a row written by the previous
 * release), one stored for another connection than the row's `connection_id` (the previous release
 * rewrote the row since), or one that does not parse. The row then reads as no hello yet.
 */
function consentOf(v: unknown, connectionId: unknown): Pick<Connection, "consent"> | null {
  const stored = json(v) as {
    connectionId?: unknown;
    consent?: unknown;
  } | null;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
  if (typeof connectionId !== "string" || stored.connectionId !== connectionId) return null;
  try {
    const consent = parseMachineConsent(stored.consent);
    return { consent };
  } catch {
    return null;
  }
}

function connectionOf(r: Row | undefined): Connection | null {
  if (!r) return null;
  const roots = json(r.roots) as Record<string, unknown> | null;
  const consent = consentOf(r.consent, r.connection_id);
  if (
    !roots ||
    typeof roots.workspace !== "string" ||
    typeof roots.skills !== "string" ||
    typeof roots.tmp !== "string" ||
    !consent ||
    typeof r.machine_id !== "string" ||
    typeof r.connection_id !== "string" ||
    typeof r.org_id !== "string"
  )
    return null;
  return {
    deviceId: String(r.device_id),
    orgId: r.org_id,
    machineId: r.machine_id,
    connectionId: r.connection_id,
    machineEpoch: Number(r.machine_epoch),
    roots: { workspace: roots.workspace, skills: roots.skills, tmp: roots.tmp },
    home: typeof r.home === "string" ? r.home : null,
    sessionIsolation: r.session_isolation === true,
    features: storedFeatures(r.features),

    ...consent,
  };
}

async function readIn(db: Db, deviceId: string): Promise<DeviceState> {
  const [c, b] = await Promise.all([
    db.selectFrom("connections").selectAll().where("device_id", "=", deviceId).executeTakeFirst(),
    db.selectFrom("bindings").selectAll().where("device_id", "=", deviceId).executeTakeFirst(),
  ]);
  return { connection: connectionOf(c), binding: bindingOf(b) };
}

async function writeConnection(db: Db, c: Connection): Promise<void> {
  const values = {
    device_id: c.deviceId,
    org_id: c.orgId,
    machine_id: c.machineId,
    connection_id: c.connectionId,
    machine_epoch: c.machineEpoch,
    roots: JSON.stringify(c.roots),
    home: c.home,
    session_isolation: c.sessionIsolation,
    features: c.features,
    permission_support: JSON.stringify({}),
    consent: storedConsent(c.connectionId, c.consent),
    instance_generation: null,
    runtime_identity: null,
    updated_at: sql`now()`,
  };
  const { device_id: _key, org_id: orgId, ...update } = values;
  const existing = await db
    .updateTable("connections")
    .set(update)
    .where("device_id", "=", c.deviceId)
    .where("org_id", "=", orgId)
    .returning("device_id")
    .executeTakeFirst();
  if (existing) return;

  // Under RLS a foreign row is invisible to UPDATE but still occupies the device key.
  const inserted = await db
    .insertInto("connections")
    .values(values)
    .onConflict((oc) => oc.column("device_id").doNothing())
    .returning("device_id")
    .executeTakeFirst();
  if (!inserted) throw new ConnectionOrganizationMismatch("The device key is already assigned");
}

async function writeBinding(db: Db, b: Binding): Promise<void> {
  const connection = await db
    .selectFrom("connections")
    .select("org_id")
    .where("device_id", "=", b.deviceId)
    .executeTakeFirst();
  if (typeof connection?.org_id !== "string")
    throw new Error("A binding requires an authenticated connection");
  const values = {
    device_id: b.deviceId,
    org_id: connection.org_id,
    // Keep the existing non-null columns during rollout. Earlier bindings cannot resume.
    instance_id: b.deviceId,
    generation: b.generation,
    binding_id: "protocol-10",
    previous_generation: null,
    status: b.status === "pending" ? "awaiting-device" : "installed",
    runtime_identity: null,
    permission_support: null,
    destroying: b.status === "destroying",
    unattested: b.status === "retired",
    limits: null,
    fence_token: b.fenceToken ?? null,
    updated_at: sql`now()`,
  };
  const { device_id: _key, ...update } = values;
  await db
    .insertInto("bindings")
    .values(values)
    .onConflict((oc) => oc.column("device_id").doUpdateSet(update))
    .execute();
}

/** One device's writers, serialized for the transaction (released at its end). */
const lockDevice = (trx: Db, deviceId: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${`device-local:${deviceId}`}, 0))`.execute(
    trx,
  );

async function loadScopedFileSystem(
  trx: Db,
  deviceId: string,
  state: DeviceState,
  fixtureOrgId: string | undefined,
): Promise<void> {
  const scope = await sql<{
    org: string | null;
  }>`SELECT CASE WHEN current_setting('capybara.scope',true)='org' THEN nullif(current_setting('capybara.org_id',true),'') END AS org`.execute(
    trx,
  );
  const scoped = scope.rows[0]?.org ?? fixtureOrgId;
  if (scoped) state.scopedOrgId = scoped;
  const fs = await trx
    .selectFrom("file_systems")
    .selectAll()
    .where("device_id", "=", deviceId)
    .executeTakeFirst();
  if (fs) {
    state.fileSystem = {
      id: fs.fs_id,
      orgId: fs.org_id,
      deleted: fs.deleted,
      legacy: fs.legacy,
    };
  }
  const owner = state.connection?.orgId ?? scoped;
  if (
    (scoped && state.connection && scoped !== state.connection.orgId) ||
    (owner && fs && owner !== fs.org_id)
  ) {
    throw new ConnectionOrganizationMismatch("File system ownership mismatch");
  }
}

async function writeFileSystemChange(
  trx: Db,
  deviceId: string,
  hadFileSystem: boolean,
  fs: NonNullable<DeviceState["fileSystem"]>,
): Promise<void> {
  const values = { fs_id: fs.id, legacy: fs.legacy, deleted: fs.deleted };
  if (hadFileSystem) {
    await trx
      .updateTable("file_systems")
      .set(values)
      .where("device_id", "=", deviceId)
      .where("org_id", "=", fs.orgId)
      .executeTakeFirstOrThrow();
  } else {
    await trx
      .insertInto("file_systems")
      .values({ ...values, device_id: deviceId, org_id: fs.orgId })
      .execute();
  }
  if (fs.deleted) {
    await trx
      .deleteFrom("connections")
      .where("device_id", "=", deviceId)
      .where("org_id", "=", fs.orgId)
      .execute();
  }
}

async function runLifecycle<T>(
  // biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
  db: Kysely<any>,
  deviceId: string,
  fn: (state: DeviceState) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    const lock = await sql<{
      held: boolean;
    }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`device-local:lifecycle:${deviceId}`},0)) AS held`.execute(
      trx,
    );
    if (!lock.rows[0]?.held) throw new Error("Another device lifecycle request is in progress");
    return fn(await readIn(trx, deviceId));
  });
}

async function runChange<T>(
  // biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
  db: Kysely<any>,
  deviceId: string,
  fn: Parameters<DeviceRows["change"]>[1],
  withFileSystem: boolean | undefined,
  fixtureOrgId: string | undefined,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await lockDevice(trx, deviceId);
    const state = await readIn(trx, deviceId);
    if (withFileSystem) await loadScopedFileSystem(trx, deviceId, state, fixtureOrgId);
    const c = fn(state);
    if (c.fileSystem) {
      await writeFileSystemChange(trx, deviceId, Boolean(state.fileSystem), c.fileSystem);
    }
    if (c.connection) await writeConnection(trx, c.connection);
    if (c.binding) await writeBinding(trx, c.binding);
    return c.result as T;
  });
}

/**
 * {@link DeviceRows} over the plugin's schema (`ctx.db`, already switched to
 * `plugin_device_local`): every row is keyed by device id; a change takes a transaction-scoped
 * advisory lock on the device (no lock outlives its transaction, nothing is held in memory).
 */
// biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
export function pgRows(getDb: () => Kysely<any>, fixtureOrgId?: string): DeviceRows {
  return {
    read: (deviceId) => readIn(getDb(), deviceId),
    async deviceOfFileSystem(id) {
      const row = await getDb()
        .selectFrom("file_systems")
        .select("device_id")
        .where("fs_id", "=", id)
        .executeTakeFirst();
      return row?.device_id;
    },
    // Serialize only lifecycle dispatch. A second transaction can still reserve a destroy
    // fence and stop admission. A process crash releases this lock without a timer.
    lifecycle: (deviceId, fn) => runLifecycle(getDb(), deviceId, fn),
    change: (deviceId, fn, withFileSystem) =>
      runChange(getDb(), deviceId, fn, withFileSystem, fixtureOrgId),
    async connectionOf(deviceId, orgId) {
      const db = getDb();
      const r = await db
        .selectFrom("connections")
        .selectAll()
        .where("device_id", "=", deviceId)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      return connectionOf(r);
    },
    forget: (deviceId) =>
      getDb()
        .transaction()
        .execute(async (trx) => {
          await lockDevice(trx, deviceId);
          await trx.deleteFrom("connections").where("device_id", "=", deviceId).execute();
          await trx.deleteFrom("bindings").where("device_id", "=", deviceId).execute();
        }),
  };
}
