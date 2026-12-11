import { readdirSync, readFileSync } from "node:fs";
import {
  createDb,
  prepareRlsTestDb,
  startTestPostgres,
  testKernelConfig,
  testMigrationUrl,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const migrations = new URL("../migrations/", import.meta.url);
const migrationFiles = readdirSync(migrations)
  .filter((file) => file.endsWith(".sql"))
  .sort();

const RLS_OFF = [
  { relname: "bindings", relrowsecurity: false, relforcerowsecurity: false },
  { relname: "connections", relrowsecurity: false, relforcerowsecurity: false },
];

const RLS_ON = [
  { relname: "bindings", relrowsecurity: true, relforcerowsecurity: true },
  { relname: "connections", relrowsecurity: true, relforcerowsecurity: true },
];

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let admin: ReturnType<typeof createDb>;
let ownerDb: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  admin = createDb(pg.url, 1);
  const { db: configDb } = testKernelConfig(
    { pg: pg.url, redis: "redis://127.0.0.1:6379" },
    { db: { url: pg.url, rls: "enforce" }, extensions: [] },
  );
  await prepareRlsTestDb(configDb);
  ownerDb = createDb(await testMigrationUrl(pg.url), 1);
});

beforeEach(async () => {
  await sql`DROP SCHEMA IF EXISTS plugin_device_local CASCADE`.execute(admin);
  await sql`CREATE SCHEMA plugin_device_local AUTHORIZATION capybara_owner`.execute(admin);
});

afterAll(async () => {
  await ownerDb?.destroy();
  await admin?.destroy();
  await pg?.stop();
});

async function apply(number: number) {
  const name = migrationFiles[number - 1];
  if (!name?.startsWith(String(number).padStart(4, "0"))) {
    throw new Error(`Missing migration ${number}`);
  }
  await ownerDb.transaction().execute(async (tx) => {
    await sql`SET LOCAL search_path TO plugin_device_local, public`.execute(tx);
    await sql.raw(readFileSync(new URL(name, migrations), "utf8")).execute(tx);
  });
}

async function runOwnerSql(statement: string) {
  await ownerDb.transaction().execute(async (tx) => {
    await sql`SET LOCAL search_path TO plugin_device_local, public`.execute(tx);
    await sql.raw(statement).execute(tx);
  });
}

async function rlsFlags() {
  const { rows } = await sql<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'plugin_device_local'
      AND c.relname IN ('bindings', 'connections')
    ORDER BY c.relname
  `.execute(admin);
  return rows;
}

it("backfills binding ownership and refuses orphan and mismatched bindings", async () => {
  for (let number = 1; number <= 7; number++) await apply(number);
  const db = ownerDb.withSchema("plugin_device_local");
  await db
    .insertInto("connections")
    .values(
      ["normal", "mismatched"].map((device_id) => ({
        device_id,
        org_id: "a",
        machine_id: "m",
        connection_id: "c",
        mode: "os",
        roots: "{}",
        session_isolation: false,
        features: [],
        permission_support: "{}",
      })),
    )
    .execute();
  const binding = (device_id: string) => ({
    device_id,
    instance_id: device_id,
    generation: "10",
    binding_id: "binding",
    status: "awaiting-device",
  });
  await db
    .insertInto("bindings")
    .values([binding("normal"), binding("orphan")])
    .execute();
  // Recreate a bad row imported with foreign-key enforcement disabled.
  await admin.transaction().execute(async (tx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(tx);
    await tx
      .withSchema("plugin_device_local")
      .insertInto("bindings")
      .values({ ...binding("mismatched"), org_id: "b" })
      .execute();
  });

  await expect(apply(8)).rejects.toThrow(/1 orphan bindings.*verified connection/);
  await db.deleteFrom("bindings").where("device_id", "=", "orphan").execute();
  await expect(apply(8)).rejects.toThrow(/1 mismatched bindings.*authenticated connection/);
  expect(
    await db.selectFrom("bindings").select("org_id").where("device_id", "=", "normal").execute(),
  ).toEqual([{ org_id: null }]);
  await db
    .updateTable("bindings")
    .set({ org_id: "a" })
    .where("device_id", "=", "mismatched")
    .execute();
  await apply(8);
  expect(await rlsFlags()).toEqual(RLS_OFF);
  await apply(9);
  expect(await rlsFlags()).toEqual(RLS_ON);
  expect(
    await db.selectFrom("bindings").select(["device_id", "org_id"]).orderBy("device_id").execute(),
  ).toEqual([
    { device_id: "mismatched", org_id: "a" },
    { device_id: "normal", org_id: "a" },
  ]);
});

it("refuses 0009 RLS activation when the schema, policy, ownership, or nullability drifts", async () => {
  const policyMessage =
    /Device Local RLS requires owned, non-null org_id tables with the canonical org_scope policy/;
  const inventoryMessage =
    /Device Local RLS table inventory mismatch\. Expected \{bindings,connections\}, got \{bindings,connections,extra_org_table\}/;

  for (let number = 1; number <= 8; number++) await apply(number);

  const cases: Array<{
    label: string;
    drift: () => Promise<void>;
    revert: () => Promise<void>;
    expected: RegExp;
  }> = [
    {
      label: "non-canonical USING policy expression",
      drift: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections USING (true) WITH CHECK (rls_admits(org_id))",
        ),
      revert: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      expected: policyMessage,
    },
    {
      label: "non-canonical WITH CHECK policy expression",
      drift: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON bindings; CREATE POLICY org_scope ON bindings USING (rls_admits(org_id)) WITH CHECK (true)",
        ),
      revert: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON bindings; CREATE POLICY org_scope ON bindings USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      expected: policyMessage,
    },
    {
      label: "non-ALL policy command",
      drift: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections FOR UPDATE USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      revert: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      expected: policyMessage,
    },
    {
      label: "restrictive org_scope policy",
      drift: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections AS RESTRICTIVE USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      revert: () =>
        runOwnerSql(
          "DROP POLICY org_scope ON connections; CREATE POLICY org_scope ON connections USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        ),
      expected: policyMessage,
    },
    {
      label: "extra policy",
      drift: () => runOwnerSql("CREATE POLICY unexpected ON connections USING (true)"),
      revert: () => runOwnerSql("DROP POLICY IF EXISTS unexpected ON connections"),
      expected: policyMessage,
    },
    {
      label: "foreign table owner",
      drift: async () => {
        // Grant the foreign role to capybara_owner so LOCK TABLE succeeds and 0009's ownership check fires.
        await sql`CREATE ROLE foreign_device_local_owner`.execute(admin);
        await sql`GRANT foreign_device_local_owner TO capybara_owner`.execute(admin);
        await sql`ALTER TABLE plugin_device_local.connections OWNER TO foreign_device_local_owner`.execute(
          admin,
        );
      },
      revert: async () => {
        await sql`ALTER TABLE plugin_device_local.connections OWNER TO capybara_owner`.execute(
          admin,
        );
        await sql`REVOKE foreign_device_local_owner FROM capybara_owner`.execute(admin);
        await sql`DROP ROLE IF EXISTS foreign_device_local_owner`.execute(admin);
      },
      expected: policyMessage,
    },
    {
      label: "extra table with org_id",
      drift: () =>
        runOwnerSql("CREATE TABLE extra_org_table (id text PRIMARY KEY, org_id text NOT NULL)"),
      revert: () => runOwnerSql("DROP TABLE IF EXISTS extra_org_table"),
      expected: inventoryMessage,
    },
    {
      label: "nullable org_id",
      drift: () => runOwnerSql("ALTER TABLE connections ALTER COLUMN org_id DROP NOT NULL"),
      revert: () => runOwnerSql("ALTER TABLE connections ALTER COLUMN org_id SET NOT NULL"),
      expected: policyMessage,
    },
  ];

  for (const testCase of cases) {
    await testCase.drift();
    try {
      await expect(apply(9), testCase.label).rejects.toThrow(testCase.expected);
      expect(await rlsFlags(), testCase.label).toEqual(RLS_OFF);
    } finally {
      await testCase.revert();
    }
  }

  expect(await rlsFlags()).toEqual(RLS_OFF);
  await apply(9);
  expect(await rlsFlags()).toEqual(RLS_ON);
});

it("0010 removes the protocol 6 rows, keeps their columns for the drain and adds the consent", async () => {
  for (let number = 1; number <= 9; number++) await apply(number);
  const db = ownerDb.withSchema("plugin_device_local");
  await db
    .insertInto("connections")
    .values({
      device_id: "old",
      org_id: "a",
      machine_id: "m",
      connection_id: "c",
      mode: "os",
      roots: "{}",
      session_isolation: false,
      features: [],
      permission_support: "{}",
      owner_report: "{}",
      shared_project_roots: ["/p"],
    })
    .execute();
  await db
    .insertInto("bindings")
    .values({
      device_id: "old",
      org_id: "a",
      instance_id: "old",
      generation: "10",
      binding_id: "binding",
      status: "installed",
      owner_ceiling: "{}",
      project_reach_generation: "10",
      verified_project_reach: "workspace",
    })
    .execute();

  await apply(10);

  // every machine signs in again on protocol 7: no protocol 6 row is kept
  expect(await db.selectFrom("connections").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("bindings").selectAll().execute()).toEqual([]);
  const { rows } = await sql<{ table_name: string; column_name: string; is_nullable: string }>`
    SELECT table_name, column_name, is_nullable FROM information_schema.columns
    WHERE table_schema = 'plugin_device_local' AND table_name IN ('bindings', 'connections')
    ORDER BY table_name, column_name
  `.execute(admin);
  const nullable = (table: string, column: string) =>
    rows.find((r) => r.table_name === table && r.column_name === column)?.is_nullable;
  // expand only: the protocol 6 columns stay until the contraction release
  for (const [table, column] of [
    ["bindings", "owner_ceiling"],
    ["bindings", "project_reach_checks"],
    ["bindings", "project_reach_generation"],
    ["bindings", "project_reach_proof"],
    ["bindings", "verified_project_reach"],
    ["connections", "owner_report"],
    ["connections", "shared_project_roots"],
  ] as const)
    expect(nullable(table, column), `${table}.${column}`).toBeDefined();
  expect(nullable("connections", "mode")).toBe("YES");
  expect(nullable("connections", "consent")).toBe("YES");
  // row-level security stays on and forced
  expect(await rlsFlags()).toEqual(RLS_ON);
  // a protocol 7 row writes none of the old columns
  await db
    .insertInto("connections")
    .values({
      device_id: "new",
      org_id: "a",
      machine_id: "m",
      connection_id: "c",
      roots: "{}",
      session_isolation: false,
      features: [],
      permission_support: "{}",
      consent: JSON.stringify({
        revision: 1,
        outsideSandbox: "on",
        hostServices: "off",
        services: [],
      }),
    })
    .execute();
  await db
    .insertInto("bindings")
    .values({
      device_id: "new",
      org_id: "a",
      instance_id: "new",
      generation: "1",
      binding_id: "b",
      status: "awaiting-device",
    })
    .execute();
});
