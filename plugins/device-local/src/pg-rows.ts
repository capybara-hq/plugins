import { type SandboxLimits, validateAllowHost } from "@capybara-hq/plugin-sdk";
import {
  type DeviceFeature,
  type DeviceRuntimeIdentity,
  parseOwnerCeilingReport,
  parseSandboxPermissionSupport,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { type Kysely, sql, type Transaction } from "kysely";
import { storedOwnerReportOf } from "./owner-report.js";
import {
  type Binding,
  type Connection,
  ConnectionOrganizationMismatch,
  type DeviceRows,
  type DeviceState,
  type InstalledBinding,
} from "./store.js";

// biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
type Db = Kysely<any> | Transaction<any>;
type Row = Record<string, unknown>;

const HASH = /^[a-f0-9]{64}$/;
/**
 * Every feature the protocol defines, once: a feature the SDK adds fails the type check here
 * until it is listed, so a stored connection never loses a feature its hello announced.
 */
// capybara:allow-module-state a frozen record of the protocol's known features, never written
const KNOWN_FEATURES: Readonly<Record<DeviceFeature, true>> = Object.freeze({
  networkReport: true,
  projects: true,
  loopbackPorts: true,
  projectReach: true,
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

/** A stored runtime identity, or null when it is not a complete one. */
function identityOf(v: unknown): DeviceRuntimeIdentity | null {
  const o = json(v) as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  const { runtimeHash, helperHash, imageFingerprint, instanceGeneration } = o;
  if (
    typeof runtimeHash !== "string" ||
    !HASH.test(runtimeHash) ||
    typeof helperHash !== "string" ||
    !HASH.test(helperHash) ||
    typeof imageFingerprint !== "string" ||
    !HASH.test(imageFingerprint) ||
    typeof instanceGeneration !== "string"
  )
    return null;
  return { runtimeHash, helperHash, imageFingerprint, instanceGeneration };
}

/** The installed facts of a row, or undefined when any of them is unreadable (fail closed). */
function installedOf(r: Row): InstalledBinding | undefined {
  const runtimeIdentity = identityOf(r.runtime_identity);
  if (!runtimeIdentity) return undefined;
  try {
    return {
      runtimeIdentity,
      permissionSupport: parseSandboxPermissionSupport(json(r.permission_support)),
      ownerCeiling: parseOwnerCeilingReport(json(r.owner_ceiling)),
    };
  } catch {
    return undefined;
  }
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Stored limits, or undefined when they are not complete valid ones (the handle's create-time
 * limits then stand, which the kernel gave the generation).
 */
function limitsOf(v: unknown): SandboxLimits | undefined {
  const o = json(v) as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return undefined;
  const n = o.network as Record<string, unknown> | null;
  if (
    !isCount(o.cpu) ||
    !isCount(o.memoryMb) ||
    !isCount(o.diskMb) ||
    !n ||
    typeof n !== "object" ||
    (n.kind !== "open-public" && n.kind !== "allowlist") ||
    !Array.isArray(n.hosts) ||
    !n.hosts.every((h) => typeof h === "string" && validateAllowHost(h).length === 0)
  )
    return undefined;
  return {
    cpu: o.cpu,
    memoryMb: o.memoryMb,
    diskMb: o.diskMb,
    network: { kind: n.kind, hosts: [...(n.hosts as string[])] },
  };
}

/** A stored fence token (pg returns bigint as a string), or undefined. */
function tokenOf(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const t = Number(v);
  return Number.isSafeInteger(t) && t >= 0 ? t : undefined;
}

function reachChecksOf(raw: unknown): NonNullable<Binding["projectReachChecks"]> {
  const checks: NonNullable<Binding["projectReachChecks"]> = {};
  const value = json(raw);
  if (typeof value !== "object" || value === null) return checks;
  for (const ceiling of ["workspace", "paths"] as const) {
    const check = (value as Record<string, unknown>)[ceiling];
    if (check === "verified") checks[ceiling] = check;
    else if (
      typeof check === "object" &&
      check !== null &&
      "holder" in check &&
      typeof check.holder === "string" &&
      "expiresAt" in check &&
      typeof check.expiresAt === "number" &&
      Number.isSafeInteger(check.expiresAt)
    )
      checks[ceiling] = { holder: check.holder, expiresAt: check.expiresAt };
  }
  return checks;
}

function bindingOf(r: Row | undefined): Binding | null {
  if (!r) return null;
  const installed = r.status === "installed" ? installedOf(r) : undefined;
  const limits = limitsOf(r.limits);
  const fenceToken = tokenOf(r.fence_token);
  const generation = String(r.generation);
  const proofIsCurrent = r.project_reach_generation === generation;
  const proof = proofIsCurrent ? r.project_reach_proof : undefined;
  const reach = proofIsCurrent ? r.verified_project_reach : undefined;
  return {
    deviceId: String(r.device_id),
    instanceId: String(r.instance_id),
    generation,
    bindingId: String(r.binding_id),
    previousGeneration: r.previous_generation === null ? null : String(r.previous_generation),
    // an installed row whose facts are unreadable admits nothing until a binding answer again
    status: installed ? "installed" : "awaiting-device",
    ...(installed && { installed }),
    ...(installed && r.unattested === true && { unattested: true as const }),
    ...(limits && { limits }),
    ...(fenceToken !== undefined && { fenceToken }),
    ...(proof === "failed" && { projectReachProof: proof }),
    ...(proofIsCurrent &&
      r.project_reach_checks != null && {
        projectReachChecks: reachChecksOf(r.project_reach_checks),
      }),
    ...(reach === "workspace" || reach === "paths" || reach === "machine"
      ? { verifiedProjectReach: reach }
      : {}),
  };
}

/** Support that admits nothing, for a stored hello support that no longer parses. */
const UNREADABLE_SUPPORT = parseSandboxPermissionSupport({
  version: 2,
  boundary: "operation",
  restricted: null,
  network: { openPublic: false, allowlist: false, perOperationHosts: false },
  outsideSandbox: false,
  background: false,
  unavailableReason:
    "The stored hello is unreadable; the machine reports it again when it reconnects",
});

function connectionOf(r: Row | undefined): Connection | null {
  if (!r) return null;
  const roots = json(r.roots) as Record<string, unknown> | null;
  if (
    !roots ||
    typeof roots.workspace !== "string" ||
    typeof roots.skills !== "string" ||
    typeof roots.tmp !== "string" ||
    (r.mode !== "os" && r.mode !== "docker") ||
    typeof r.machine_id !== "string" ||
    typeof r.connection_id !== "string" ||
    typeof r.org_id !== "string"
  )
    return null;
  let permissionSupport = UNREADABLE_SUPPORT;
  try {
    permissionSupport = parseSandboxPermissionSupport(json(r.permission_support));
  } catch {
    // kept closed
  }
  return {
    deviceId: String(r.device_id),
    orgId: r.org_id,
    machineId: r.machine_id,
    connectionId: r.connection_id,
    machineEpoch: Number(r.machine_epoch),
    mode: r.mode,
    roots: { workspace: roots.workspace, skills: roots.skills, tmp: roots.tmp },
    home: typeof r.home === "string" ? r.home : null,
    sessionIsolation: r.session_isolation === true,
    features: storedFeatures(r.features),
    permissionSupport,
    ownerReport: storedOwnerReportOf(json(r.owner_report)),
    sharedProjectRoots: Array.isArray(r.shared_project_roots)
      ? r.shared_project_roots.filter((p): p is string => typeof p === "string")
      : [],
    instanceGeneration: typeof r.instance_generation === "string" ? r.instance_generation : null,
    runtimeIdentity: identityOf(r.runtime_identity),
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
    mode: c.mode,
    roots: JSON.stringify(c.roots),
    home: c.home,
    session_isolation: c.sessionIsolation,
    features: c.features,
    permission_support: JSON.stringify(c.permissionSupport),
    owner_report: c.ownerReport === null ? null : JSON.stringify(c.ownerReport),
    shared_project_roots: c.sharedProjectRoots,
    instance_generation: c.instanceGeneration,
    runtime_identity: c.runtimeIdentity === null ? null : JSON.stringify(c.runtimeIdentity),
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
    instance_id: b.instanceId,
    generation: b.generation,
    binding_id: b.bindingId,
    previous_generation: b.previousGeneration,
    status: b.status,
    runtime_identity: b.installed ? JSON.stringify(b.installed.runtimeIdentity) : null,
    permission_support: b.installed ? JSON.stringify(b.installed.permissionSupport) : null,
    owner_ceiling: b.installed ? JSON.stringify(b.installed.ownerCeiling) : null,
    unattested: b.unattested === true,
    limits: b.limits === undefined ? null : JSON.stringify(b.limits),
    fence_token: b.fenceToken ?? null,
    project_reach_generation:
      b.projectReachProof || b.projectReachChecks || b.verifiedProjectReach ? b.generation : null,
    project_reach_checks: b.projectReachChecks ? JSON.stringify(b.projectReachChecks) : null,
    project_reach_proof: b.projectReachProof ?? null,
    verified_project_reach: b.verifiedProjectReach ?? null,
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

/**
 * {@link DeviceRows} over the plugin's schema (`ctx.db`, already switched to
 * `plugin_device_local`): every row is keyed by device id; a change takes a transaction-scoped
 * advisory lock on the device (no lock outlives its transaction, nothing is held in memory).
 */
// biome-ignore lint/suspicious/noExplicitAny: ctx.db is an untyped Kysely switched to the schema
export function pgRows(getDb: () => Kysely<any>): DeviceRows {
  return {
    read: (deviceId) => readIn(getDb(), deviceId),
    change: (deviceId, fn) =>
      getDb()
        .transaction()
        .execute(async (trx) => {
          await lockDevice(trx, deviceId);
          const state = await readIn(trx, deviceId);
          const c = fn(state);
          if (c.connection) await writeConnection(trx, c.connection);
          if (c.binding) await writeBinding(trx, c.binding);
          return c.result;
        }),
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
