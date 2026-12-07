import { fileURLToPath } from "node:url";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  createDb,
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  FakeDialInMachine,
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
  prepareRlsTestDb,
  registerTestExtensionNames,
  signInFakeMachine,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  TEST_PASSWORD,
  type TestContainer,
  type TestKernel,
  testExtensionDbUrl,
  testKernelConfig,
  waitFor,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgRows, revisionOf, storeOver } from "../src/index.js";
import { createProjectReachGate } from "../src/project-reach.js";
import { fakeLog, LIMITS, OWNER_CEILING, ROOTS, SUPPORT } from "./fakes.js";

/**
 * device-local in one in-process kernel (api, worker and gateway roles): a fake machine speaking
 * `capybara-device/6` signs in to a device of this provider, says hello and changes its owner
 * ceiling; the kernel stores the provider's report and its revision. Operations against a real
 * capybara-device are the end-to-end test's.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const DEVICE_LOCAL = fileURLToPath(new URL("../src/index.ts", import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  const config = testKernelConfig(
    { pg: pgc.url, redis: rd.url },
    {
      db: { url: pgc.url, rls: "enforce" },
      extensions: [DEVICE_LOCAL],
      roles: ["api", "worker", "gateway"],
      http: { port: 0, publicUrl: "https://cap.example.com/" },
    },
  );
  await registerTestExtensionNames(["device-local"]);
  const runtime = await prepareRlsTestDb(config.db);
  k = await startTestKernel({ ...config, db: runtime }, { resolveFrom: PLUGIN_DIR });
}, 120_000);

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** Signs `name` in and returns the session's Cookie header value (the device confirm needs it). */
async function sessionCookie(name: string): Promise<string> {
  const res = await k.http.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
    payload: JSON.stringify({ login: name, password: TEST_PASSWORD }),
  });
  expect(res.statusCode, res.body).toBe(200);
  const set = res.headers["set-cookie"];
  return (Array.isArray(set) ? set : [String(set)]).map((c) => c.split(";")[0]).join("; ");
}

/** An unbound program's hello body (it just signed in: no instance generation yet). */
const unboundHello = (ownerCeiling = { ...OWNER_CEILING, outsideSandbox: true }) => ({
  mode: "os",
  roots: ROOTS,
  sessionIsolation: false,
  features: ["networkReport", "projects"],
  home: "/home/me",
  permissionSupport: {
    version: 2,
    boundary: "operation",
    restricted: null,
    network: { openPublic: false, allowlist: false, perOperationHosts: false },
    outsideSandbox: false,
    background: false,
    unavailableReason: "The instance is not bound yet",
  },
  ownerCeiling,
  instanceGeneration: null,
});

type DeviceViewJson = {
  online: boolean | null;
  report: {
    revision: string;
    description: { en: string; zh?: string };
    home: string | null;
  } | null;
};

describe("device-local in a kernel", () => {
  let owner: KernelRequest;
  let cookie: string;
  let orgId: string;

  beforeAll(async () => {
    await createLocalAccount(db, "owner");
    owner = await login(k, "owner");
    cookie = await sessionCookie("owner");
    orgId = await createOrg(owner);
    await enableOrgExtension(owner, orgId, "device-local");
  });

  const view = async (deviceId: string, req = owner) => {
    const r = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices/${deviceId}` });
    return { status: r.statusCode, body: (r.json() as { device: DeviceViewJson }).device };
  };

  it("a device signed in with capybara-device/6 reads online and its report revision reaches devices.report_revision", async () => {
    const signedIn = await signInFakeMachine(k, {
      orgId,
      session: cookie,
      provider: "device-local",
      protocol: DEVICE_DIAL_IN_PROTOCOL,
    });
    const machine = await FakeDialInMachine.connect({
      url: `ws://127.0.0.1:${k.port}/device/connect`,
      credential: signedIn.credential,
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      hello: unboundHello(),
    });
    try {
      const first = await waitFor(async () => {
        const v = await view(signedIn.deviceId);
        return v.body.online === true && v.body.report?.description.en.includes("per approved call")
          ? v.body
          : null;
      });
      expect(first.report?.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(first.report?.home).toBe("/home/me");
      const stored = await db
        .selectFrom("devices")
        .select(sql<string>`report->>'revision'`.as("revision"))
        .where("id", "=", signedIn.deviceId)
        .executeTakeFirstOrThrow();
      expect(stored.revision).toBe(first.report?.revision);

      // the owner turns running outside the sandbox off on the machine
      await machine.send({
        type: "policy",
        ownerCeiling: {
          ...OWNER_CEILING,
          sequence: 2,
          revision: "owner-2",
          outsideSandbox: false,
        },
      });
      const second = await waitFor(async () => {
        const v = await view(signedIn.deviceId);
        return v.body.report?.revision !== first.report?.revision ? v.body : null;
      });
      expect(second.report?.description.en).toContain(
        "the machine's owner keeps every call in the sandbox",
      );
      expect(second.report?.description.zh).toContain("本机所有者让每个调用都留在沙箱内");

      // The first hello records the authenticated organization.
      const row = await sql<{ org_id: string | null }>`
        SELECT org_id FROM plugin_device_local.connections WHERE device_id = ${signedIn.deviceId}
      `.execute(raw);
      expect(row.rows).toEqual([{ org_id: orgId }]);
    } finally {
      await machine.close();
    }
  });

  it("a hello the provider refuses closes the connection with the provider's code", async () => {
    const signedIn = await signInFakeMachine(k, {
      orgId,
      session: cookie,
      provider: "device-local",
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      name: "refused",
    });
    const refused = await FakeDialInMachine.connect({
      url: `ws://127.0.0.1:${k.port}/device/connect`,
      credential: signedIn.credential,
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      hello: { ...unboundHello(), mode: "vm" },
    }).then(
      () => "accepted",
      (e: unknown) => String(e),
    );
    expect(refused).toContain("local.invalid_hello");
    const rows = await sql`
      SELECT 1 FROM plugin_device_local.connections WHERE device_id = ${signedIn.deviceId}
    `.execute(raw);
    expect(rows.rows).toEqual([]);
  });

  it("relays a host service event to the kernel and acks it once the kernel took it", async () => {
    const signedIn = await signInFakeMachine(k, {
      orgId,
      session: cookie,
      provider: "device-local",
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      name: "events",
    });
    const machine = await FakeDialInMachine.connect({
      url: `ws://127.0.0.1:${k.port}/device/connect`,
      credential: signedIn.credential,
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      hello: { ...unboundHello(), features: ["networkReport", "projects", "hostServices"] },
    });
    machine.onRequest(() => ({ ok: true, result: null }));
    try {
      await waitFor(async () => ((await view(signedIn.deviceId)).body.report ? true : null));
      // no host service of the kind was placed on the device: the kernel drops the event (logged)
      // and resolves, so the machine may forget it
      await machine.send({
        op: "service.event",
        name: "agents.claude",
        seq: 1,
        body: Buffer.from('{"kind":"turn"}').toString("base64"),
      });
      const ack = await waitFor(async () =>
        machine.requests.find((r) => (r as { op?: unknown }).op === "service.event.ack"),
      );
      expect(ack).toEqual({ op: "service.event.ack", name: "agents.claude", seq: 1 });
      // nothing was stored for a service that never ran there as a host service
      const stored = await sql`
        SELECT 1 FROM capybara.device_service_events WHERE device_id = ${signedIn.deviceId}
      `.execute(raw);
      expect(stored.rows).toEqual([]);
    } finally {
      await machine.close();
    }
  });

  it("binds the authenticated organization on first hello with RLS enforced", async () => {
    const otherOrg = await createOrg(owner, "Sibling");
    await enableOrgExtension(owner, otherOrg, "device-local");
    const rolePool = createDb(await testExtensionDbUrl(pgc.url, "device-local"), 1);
    const connect = (credential: string) =>
      FakeDialInMachine.connect({
        url: `ws://127.0.0.1:${k.port}/device/connect`,
        credential,
        protocol: DEVICE_DIAL_IN_PROTOCOL,
        hello: unboundHello(),
      });
    const readAsOrg = (scope: string, deviceId: string) =>
      rolePool.transaction().execute(async (tx) => {
        await sql`select set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true),
          set_config('capybara.org_id', ${scope}, true)`.execute(tx);
        return (
          await sql`select org_id from plugin_device_local.connections where device_id = ${deviceId}`.execute(
            tx,
          )
        ).rows;
      });

    let machine: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      const signIn = (name: string) =>
        signInFakeMachine(k, {
          orgId,
          session: cookie,
          provider: "device-local",
          protocol: DEVICE_DIAL_IN_PROTOCOL,
          name,
        });
      const signedIn = await signIn("first under RLS");
      machine = await connect(signedIn.credential);
      // The first hello records the authenticated org.
      expect(await readAsOrg(orgId, signedIn.deviceId)).toEqual([{ org_id: orgId }]);
      expect(await readAsOrg(otherOrg, signedIn.deviceId)).toEqual([]);
      const sibling = await owner({
        method: "GET",
        url: `/api/v1/orgs/${otherOrg}/devices/${signedIn.deviceId}`,
      });
      expect(sibling.statusCode, sibling.body).toBe(404);

      const conflict = await signIn("wrong stored organization");
      // An inconsistent fixture row is invisible to the hello's org scope but still owns the key.
      await sql`insert into plugin_device_local.connections
        (device_id, org_id, machine_id, connection_id, mode, roots, session_isolation, features, permission_support)
        values (${conflict.deviceId}, ${otherOrg}, 'old-machine', 'old-connection', 'os',
          ${JSON.stringify(ROOTS)}::jsonb, false, '{}', ${JSON.stringify(SUPPORT)}::jsonb)`.execute(
        raw,
      );
      await expect(connect(conflict.credential)).rejects.toThrow(/local.organization_mismatch/);
      expect(await readAsOrg(orgId, conflict.deviceId)).toEqual([]);
      expect(await readAsOrg(otherOrg, conflict.deviceId)).toEqual([{ org_id: otherOrg }]);
      const { rows } =
        await sql`select machine_id, connection_id from plugin_device_local.connections
        where device_id = ${conflict.deviceId}`.execute(raw);
      expect(rows).toEqual([{ machine_id: "old-machine", connection_id: "old-connection" }]);
    } finally {
      await machine?.close();
      await rolePool.destroy();
    }
  });
});

describe("the PG store (the plugin's migrated schema)", () => {
  const HASH = (c: string) => c.repeat(64);
  const RUNTIME = { runtimeHash: HASH("a"), helperHash: HASH("b"), imageFingerprint: HASH("c") };
  const binding = (generation: string, previousGeneration: string | null) => ({
    deviceId: "pg-dev",
    instanceId: "pg-dev",
    generation,
    bindingId: `b-${generation}`,
    previousGeneration,
    status: "awaiting-device" as const,
  });
  const installed = (generation: string, sequence: number) => ({
    runtimeIdentity: { ...RUNTIME, instanceGeneration: generation },
    permissionSupport: SUPPORT,
    ownerCeiling: { ...OWNER_CEILING, sequence, revision: `owner-${sequence}` },
  });

  const seedVia = { machineId: "seed-machine", connectionId: "seed-connection" };
  const seedConnection = (deviceId: string) =>
    sql`INSERT INTO plugin_device_local.connections
      (device_id, org_id, machine_id, connection_id, mode, roots, session_isolation,
        features, permission_support)
      VALUES (${deviceId}, 'org-a', ${seedVia.machineId}, ${seedVia.connectionId}, 'os',
        ${JSON.stringify(ROOTS)}::jsonb, false, '{}', ${JSON.stringify(SUPPORT)}::jsonb)`.execute(
      raw,
    );

  it("keeps the conditional binding writes, the owner report rule and the org binding", async () => {
    const store = storeOver(pgRows(() => raw.withSchema("plugin_device_local")));
    expect(await store.binding("pg-dev")).toBeNull();
    await seedConnection("pg-dev");
    // only one of two creates racing from the same previous generation commits
    const raced = await Promise.all([
      store.commitBinding(binding("100", null), null),
      store.commitBinding({ ...binding("100", null), bindingId: "other" }, null),
    ]);
    expect(raced.filter(Boolean)).toHaveLength(1);
    const committed = await store.binding("pg-dev");
    expect(committed?.status).toBe("awaiting-device");
    // an answer for another binding id never installs
    expect(await store.installBinding("pg-dev", "100", "nope", installed("100", 1), seedVia)).toBe(
      false,
    );
    expect(
      await store.installBinding(
        "pg-dev",
        "100",
        String(committed?.bindingId),
        installed("100", 1),
        seedVia,
      ),
    ).toBe(true);
    expect(await store.binding("pg-dev")).toMatchObject({
      generation: "100",
      status: "installed",
      installed: installed("100", 1),
    });
    expect((await store.binding("pg-dev"))?.unattested).toBeUndefined();

    // a connection row, written and read back through the jsonb columns
    await store.change("pg-dev", (s) => ({
      result: null,
      connection: {
        deviceId: "pg-dev",
        orgId: "org-a",
        machineId: "machine-1",
        connectionId: "connection-1",
        machineEpoch: 0,
        mode: "os",
        roots: ROOTS,
        home: "/home/me",
        sessionIsolation: false,
        features: ["projects", "loopbackPorts", "hostServices"],
        permissionSupport: SUPPORT,
        ownerReport: {
          report: { ...OWNER_CEILING, sequence: 2, revision: "owner-2" },
          observedAt: "2026-11-22T00:00:00.000Z",
          via: "hello",
        },
        sharedProjectRoots: ["/home/me/a", "/home/me/b"],
        instanceGeneration: "100",
        runtimeIdentity: { ...RUNTIME, instanceGeneration: "100" },
      },
      ...(s.binding && { binding: { ...s.binding, unattested: true as const } }),
    }));
    // A connection persisted by a previous plugin version may have an obsolete feature.
    await sql`UPDATE plugin_device_local.connections
      SET features = array_append(features, 'retirementProof') WHERE device_id = 'pg-dev'`.execute(
      raw,
    );
    const before = await store.state("pg-dev");
    expect(before.binding?.unattested).toBe(true);
    expect(before.connection).toMatchObject({
      machineId: "machine-1",
      connectionId: "connection-1",
      mode: "os",
      roots: ROOTS,
      // every known feature survives the round trip (hostServices gates host starts)
      features: ["projects", "loopbackPorts", "hostServices"],
      sharedProjectRoots: ["/home/me/a", "/home/me/b"],
    });
    // an answer sent through another machine than the recorded one is never installed
    expect(
      await store.installBinding(
        "pg-dev",
        "100",
        String(committed?.bindingId),
        installed("100", 1),
        {
          machineId: "machine-0",
          connectionId: "connection-0",
        },
      ),
    ).toBe(false);
    expect((await store.state("pg-dev")).binding?.unattested).toBe(true);
    // a stale bind answer (sequence 1 < 2) leaves the owner report, and attests the binding again
    await store.installBinding("pg-dev", "100", String(committed?.bindingId), installed("100", 1), {
      machineId: "machine-1",
      connectionId: "connection-1",
    });
    const after = await store.state("pg-dev");
    expect(after.connection?.ownerReport?.report.sequence).toBe(2);
    expect(after.binding?.unattested).toBeUndefined();
    expect(revisionOf(after.connection, after.binding)).not.toBe(
      revisionOf(before.connection, before.binding),
    );
    // the connection remains visible only in its own org
    expect((await store.connectionOf("pg-dev", "org-a"))?.orgId).toBe("org-a");
    expect(await store.connectionOf("pg-dev", "org-b")).toBeNull();
    await expect(
      store.change("pg-dev", (s) => ({
        result: null,
        ...(s.connection && { connection: { ...s.connection, orgId: "org-b" } }),
      })),
    ).rejects.toThrow("The device key is already assigned");
    expect((await store.state("pg-dev")).connection?.orgId).toBe("org-a");

    await store.forget("pg-dev");
    expect(await store.state("pg-dev")).toEqual({ connection: null, binding: null });
  });

  it("fences admissions in another PG-backed provider and keeps the fence through rebind", async () => {
    const first = storeOver(pgRows(() => raw.withSchema("plugin_device_local")));
    const second = storeOver(pgRows(() => raw.withSchema("plugin_device_local")));
    const row = { ...binding("300", null), deviceId: "pg-reach", instanceId: "pg-reach" };
    const h = { id: row.deviceId, generation: row.generation };
    const via = { machineId: "reach-machine", connectionId: "first" };
    await first.change(h.id, () => ({
      result: undefined,
      connection: {
        ...via,
        deviceId: h.id,
        orgId: "org-a",
        machineEpoch: 1,
        mode: "os",
        roots: ROOTS,
        home: null,
        sessionIsolation: false,
        features: ["projectReach"],
        permissionSupport: SUPPORT,
        ownerReport: null,
        sharedProjectRoots: [],
        instanceGeneration: h.generation,
        runtimeIdentity: null,
      },
    }));
    await first.commitBinding(row, null);
    await first.installBinding(h.id, h.generation, row.bindingId, installed(h.generation, 1), via);
    let now = 1_000;
    const gate = createProjectReachGate(first, fakeLog(), () => now);
    const anotherGate = createProjectReachGate(second, fakeLog(), () => now);
    const paths = { ceiling: "paths", instanceGeneration: h.generation } as const;
    let startedDone!: () => void;
    const started = new Promise<void>((resolve) => {
      startedDone = resolve;
    });
    let disconnectedDone!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      disconnectedDone = resolve;
    });
    const abandoned = gate(
      h,
      paths,
      async () => {
        startedDone();
        await disconnected;
        throw new Error("the old holder lost the relay");
      },
      10,
    );
    const lost = expect(abandoned).rejects.toThrow("old holder lost the relay");
    let takeoverStartedDone!: () => void;
    const takeoverStarted = new Promise<void>((resolve) => {
      takeoverStartedDone = resolve;
    });
    let takeoverReplyDone!: () => void;
    const takeoverReply = new Promise<void>((resolve) => {
      takeoverReplyDone = resolve;
    });
    try {
      await started;
      await expect(anotherGate(h, paths, async () => "sent")).rejects.toThrow("still confirming");
      await expect(anotherGate(h, undefined, async () => "status")).resolves.toBe("status");
      now = 1_010;
      const takeover = anotherGate(h, paths, async (authority, reply) => {
        takeoverStartedDone();
        await takeoverReply;
        reply?.(authority);
        return "verified";
      });
      const verified = expect(takeover).resolves.toBe("verified");
      await takeoverStarted;
      disconnectedDone();
      await lost;
      // A late rejection from the previous holder cannot release the successor's reservation.
      await expect(gate(h, paths, async () => "sent")).rejects.toThrow("still confirming");
      takeoverReplyDone();
      await verified;
      expect((await first.binding(h.id))?.projectReachChecks).toEqual({ paths: "verified" });
    } finally {
      disconnectedDone();
      takeoverReplyDone();
    }
    const authority = { ceiling: "workspace", instanceGeneration: h.generation } as const;
    let reserved!: () => void;
    const admitted = new Promise<void>((resolve) => {
      reserved = resolve;
    });
    let sendReply!: () => void;
    const respond = new Promise<void>((resolve) => {
      sendReply = resolve;
    });
    const relay = gate(h, authority, async (_authority, reply) => {
      reserved();
      await respond;
      reply?.(undefined);
    });
    const rejected = expect(relay).rejects.toThrow("did not confirm");
    try {
      await admitted;
      await expect(anotherGate(h, authority, async () => "sent")).rejects.toThrow(
        "still confirming",
      );
    } finally {
      sendReply();
    }
    await rejected;
    expect(await second.binding(h.id)).toMatchObject({ projectReachProof: "failed" });

    const reconnected = { ...via, connectionId: "second" };
    await second.change(h.id, ({ connection }) => ({
      result: undefined,
      ...(connection && { connection: { ...connection, ...reconnected } }),
    }));
    await second.installBinding(
      h.id,
      h.generation,
      row.bindingId,
      installed(h.generation, 2),
      reconnected,
    );
    await expect(anotherGate(h, undefined, async () => "sent")).rejects.toThrow("did not confirm");
    // A rolling replica on the old version can advance the binding without knowing the proof
    // columns. The prior generation's proof must not become evidence for its replacement.
    const next = { ...row, generation: "301", bindingId: "b-301", previousGeneration: "300" };
    await sql`UPDATE plugin_device_local.bindings
      SET generation = ${next.generation}, binding_id = ${next.bindingId},
          previous_generation = ${next.previousGeneration}, status = 'awaiting-device',
          runtime_identity = NULL, permission_support = NULL, owner_ceiling = NULL
      WHERE device_id = ${h.id}`.execute(raw);
    expect((await second.binding(h.id))?.projectReachProof).toBeUndefined();
    await second.installBinding(
      h.id,
      next.generation,
      next.bindingId,
      installed(next.generation, 3),
      reconnected,
    );
    await expect(
      anotherGate({ ...h, generation: "301" }, undefined, async () => "sent"),
    ).resolves.toBe("sent");
    await first.forget(h.id);
  });

  it("stores the generation's limits and fence token, refusing a stale update atomically", async () => {
    const store = storeOver(pgRows(() => raw.withSchema("plugin_device_local")));
    await seedConnection("pg-dev");
    const wider = {
      ...LIMITS,
      network: { kind: "allowlist" as const, hosts: ["example.com", "example.org"] },
    };
    expect(
      await store.commitBinding(
        { ...binding("200", null), limits: LIMITS, fenceToken: 4 },
        null,
        4,
      ),
    ).toBe(true);
    expect(await store.binding("pg-dev")).toMatchObject({ limits: LIMITS, fenceToken: 4 });
    // two updates race: the higher token wins whatever the order, the lower one is refused
    const results = await Promise.allSettled([
      store.updateLimits("pg-dev", "200", wider, 6, LIMITS),
      store.updateLimits("pg-dev", "200", wider, 5, LIMITS),
    ]);
    expect(results[0]).toEqual({ status: "fulfilled", value: "updated" });
    expect((await store.binding("pg-dev"))?.fenceToken).toBe(6);
    expect(await store.binding("pg-dev")).toMatchObject({ limits: wider });
    await expect(store.updateLimits("pg-dev", "200", LIMITS, 5, LIMITS)).rejects.toMatchObject({
      staleFence: true,
      current: 6,
    });
    // a create of a stale holder commits nothing
    await expect(
      store.commitBinding({ ...binding("201", "200"), fenceToken: 5 }, "200", 5),
    ).rejects.toMatchObject({ staleFence: true });
    expect((await store.binding("pg-dev"))?.generation).toBe("200");
    expect(await store.updateLimits("pg-dev", "199", wider, 7, LIMITS)).toBe("gone");
    await store.forget("pg-dev");
  });
});

it("requires an org on every connection and refuses sibling-org reads and writes with RLS enforced", async () => {
  const pool = createDb(await testExtensionDbUrl(pgc.url, "device-local"), 1);
  try {
    const { rows: policies } = await sql`
      SELECT p.tablename, p.policyname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_policies p
      JOIN pg_catalog.pg_class c ON c.oid = to_regclass(format('%I.%I', p.schemaname, p.tablename))
      WHERE p.schemaname = 'plugin_device_local' AND p.policyname = 'org_scope'
      ORDER BY p.tablename`.execute(raw);
    expect(policies).toEqual([
      {
        tablename: "bindings",
        policyname: "org_scope",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        tablename: "connections",
        policyname: "org_scope",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
    const device = crypto.randomUUID();
    const inScope = <T>(kind: string, org: string, run: (db: typeof pool) => Promise<T>) =>
      pool.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', ${kind}, true),
          set_config('capybara.org_id', ${org}, true)`.execute(tx);
        return run(tx.withSchema("plugin_device_local"));
      });
    const connection = (db: typeof pool) =>
      db.selectFrom("connections").select("org_id").where("device_id", "=", device).execute();

    const insert = (db: typeof pool, org: string | null) =>
      sql`INSERT INTO plugin_device_local.connections
        (device_id, org_id, machine_id, connection_id, mode, roots, session_isolation,
         features, permission_support)
        VALUES (${device}, ${org}, 'machine', 'connection', 'os',
          ${JSON.stringify(ROOTS)}::jsonb, false, '{}', ${JSON.stringify(SUPPORT)}::jsonb)`.execute(
        db,
      );

    await expect(inScope("platform", "", (db) => insert(db, null))).rejects.toMatchObject({
      code: "23502",
      column: "org_id",
    });
    await expect(inScope("org", "org-a", (db) => insert(db, "org-b"))).rejects.toMatchObject({
      code: "42501",
    });
    const binding = (db: typeof pool) =>
      db.selectFrom("bindings").select("org_id").where("device_id", "=", device).execute();
    await inScope("org", "org-a", (db) => insert(db, "org-a"));
    await expect(
      inScope("org", "org-b", (db) =>
        sql`
      INSERT INTO plugin_device_local.bindings
        (device_id, org_id, instance_id, generation, binding_id, status)
      VALUES (${device}, 'org-a', 'instance', 'gen', 'binding', 'awaiting-device')
    `.execute(db),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Pin the real plugin connection. The store opens its own write transactions on it.
    const ownStore = <T>(
      run: (store: ReturnType<typeof storeOver>, db: typeof pool) => Promise<T>,
    ) =>
      pool.connection().execute(async (conn) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', false),
          set_config('capybara.scope', 'org', false),
          set_config('capybara.org_id', 'org-a', false)`.execute(conn);
        const db = conn.withSchema("plugin_device_local");
        try {
          return await run(storeOver(pgRows(() => db)), db);
        } finally {
          await sql`RESET capybara.rls; RESET capybara.scope; RESET capybara.org_id`.execute(conn);
        }
      });
    await ownStore(async (store, db) => {
      expect(
        await store.commitBinding(
          {
            deviceId: device,
            instanceId: device,
            generation: "gen",
            bindingId: "binding",
            previousGeneration: null,
            status: "awaiting-device",
            limits: LIMITS,
            fenceToken: 1,
          },
          null,
          1,
        ),
      ).toBe(true);
      expect(
        await store.installBinding(
          device,
          "gen",
          "binding",
          {
            runtimeIdentity: {
              runtimeHash: "a".repeat(64),
              helperHash: "b".repeat(64),
              imageFingerprint: "c".repeat(64),
              instanceGeneration: "gen",
            },
            permissionSupport: SUPPORT,
            ownerCeiling: OWNER_CEILING,
          },
          { machineId: "machine", connectionId: "connection" },
        ),
      ).toBe(true);
      await db
        .updateTable("connections")
        .set({ roots: "{}" })
        .where("device_id", "=", device)
        .execute();
      expect((await store.state(device)).connection).toBeNull();
      expect(await store.updateLimits(device, "gen", LIMITS, 2, LIMITS)).toBe("updated");
    });
    expect(await inScope("org", "org-a", connection)).toEqual([{ org_id: "org-a" }]);
    expect(await inScope("org", "org-a", binding)).toEqual([{ org_id: "org-a" }]);
    await inScope("org", "org-b", async (db) => {
      expect(await pgRows(() => db).connectionOf(device, "org-b")).toBeNull();
      const update = await sql`UPDATE plugin_device_local.connections SET org_id = 'org-b'
        WHERE device_id = ${device}`.execute(db);
      expect(update.numAffectedRows).toBe(0n);
      expect(await connection(db)).toEqual([]);
      expect(await binding(db)).toEqual([]);
      const bindingUpdate = await sql`UPDATE plugin_device_local.bindings SET generation = 'wrong'
        WHERE device_id = ${device}`.execute(db);
      expect(bindingUpdate.numAffectedRows).toBe(0n);
    });
    expect(await inScope("", "", binding)).toEqual([]);
    expect(await inScope("", "", connection)).toEqual([]);
    await ownStore((store) => store.forget(device));
    expect(await inScope("org", "org-a", binding)).toEqual([]);
    expect(await inScope("org", "org-a", connection)).toEqual([]);
  } finally {
    await pool.destroy();
  }
});
