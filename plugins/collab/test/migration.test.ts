import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createDb,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  type TestContainer,
  testExtensionDbUrl,
  testKernelConfig,
} from "@capybara-hq/testing";
import { type Generated, type Kysely, sql } from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import type { CollabDatabase } from "../src/store/types.js";
import { migrate, pluginDb, SCHEMA } from "./helpers.js";

const TABLES = [
  "projects",
  "project_members",
  "workflows",
  "statuses",
  "item_types",
  "items",
  "item_links",
  "item_watchers",
  "comments",
  "activity",
  "artifacts",
  "decisions",
];

const containers: TestContainer[] = [];
afterAll(async () => {
  await Promise.all(containers.splice(0).map((c) => c.stop()));
});

describe("collab migration", { timeout: 180_000 }, () => {
  it("creates the tables with org_id, enforces (project_id, number), and is idempotent", async () => {
    const pgc = await startTestPostgres();
    containers.push(pgc);
    await migrate(pgc.url);
    const { db: scoped, destroy } = pluginDb(pgc.url);
    try {
      await scoped.connection().execute(async (db) => {
        // Raw SQL ignores withSchema: resolve table names the way the kernel runs migrations.
        await sql`SET search_path TO plugin_collab, public`.execute(db);
        const { rows } = await sql<{ table_name: string; column_name: string }>`
          SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = ${SCHEMA}`.execute(db);
        for (const t of TABLES) {
          const cols = rows.filter((r) => r.table_name === t).map((r) => r.column_name);
          expect(cols, t).toContain("org_id");
        }

        const policies = await sql`
          SELECT p.tablename, c.relrowsecurity, c.relforcerowsecurity
          FROM pg_catalog.pg_policies p
          JOIN pg_catalog.pg_class c ON c.oid = to_regclass(format('%I.%I', p.schemaname, p.tablename))
          WHERE p.schemaname = ${SCHEMA} AND p.policyname = 'org_scope'
          ORDER BY p.tablename`.execute(db);
        expect(policies.rows).toEqual(
          [...TABLES].sort().map((tablename) => ({
            tablename,
            relrowsecurity: true,
            relforcerowsecurity: true,
          })),
        );

        const project = await sql<{ id: string }>`
          INSERT INTO projects (org_id, key, name, owner_account_id) VALUES ('o1', 'P', 'P', 'a1')
          RETURNING id`.execute(db);
        const projectId = project.rows[0]?.id;
        const insertItem = () =>
          sql`INSERT INTO items (org_id, project_id, number, type, title, status_key, requester_account_id)
              VALUES ('o1', ${projectId}, 1, 'task', 't', 'todo', 'a1')`.execute(db);
        await insertItem();
        await expect(insertItem()).rejects.toThrow(/duplicate key/);
        await expect(
          sql`INSERT INTO projects (org_id, key, name, owner_account_id)
              VALUES ('o1', 'P', 'Q', 'a1')`.execute(db),
        ).rejects.toThrow(/duplicate key/);

        // Restarting uses the journal; migrations 0001–0006 remain immutable.
        await migrate(pgc.url);
        const count = await sql<{ n: string }>`SELECT count(*) AS n FROM items`.execute(db);
        expect(count.rows[0]?.n).toBe("1");
      });
    } finally {
      await destroy();
    }
  });
});

const guard = "0005_require_drained_event_outbox.sql";
const contract = "0007_drop_legacy_delivery.sql";

function cutoverSql(name: string) {
  return readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");
}

/**
 * A database prepared like a deployment's: the collab extension's split login exists and owns
 * an empty `plugin_collab`, so legacy migrations run as that login (the owner the kernel
 * requires). Returns the admin pool, which bypasses RLS to seed and inspect, and the login pool.
 */
async function legacyDatabase(pgUrl: string) {
  await registerTestExtensionNames(["collab"]);
  const { db: config } = testKernelConfig(
    { pg: pgUrl, redis: "redis://127.0.0.1:6379" },
    { db: { url: pgUrl, rls: "enforce" }, extensions: [] },
  );
  await prepareRlsTestDb(config);
  const admin = pluginDb(pgUrl);
  const loginPool = createDb(await testExtensionDbUrl(pgUrl, "collab"), 1);
  const owner = (loginPool as unknown as typeof admin.db).withSchema(SCHEMA);
  return {
    db: admin.db,
    owner,
    destroy: async () => {
      await loginPool.destroy();
      await admin.destroy();
    },
  };
}

async function runCutoverMigration(
  db: ReturnType<typeof pluginDb>["db"],
  name: string,
  journal = false,
) {
  await db.transaction().execute(async (tx) => {
    await sql`SET LOCAL search_path TO plugin_collab, public`.execute(tx);
    await sql`SET LOCAL capybara.scope TO 'platform'`.execute(tx);
    const source = cutoverSql(name);
    await sql.raw(source).execute(tx);
    if (journal) {
      const checksum = createHash("sha256").update(source).digest("hex");
      await sql`INSERT INTO _migrations (name, checksum) VALUES (${name}, ${checksum})`.execute(tx);
    }
  });
}

type LegacyOutbox = {
  id: Generated<string>;
  org_id: string;
  type: string;
  subject: string;
  actor: string;
  dedupe_key: string;
  emitted_at: Generated<Date | null>;
  failed_at: Generated<Date | null>;
};

it("rolls back the drain guard for pending and failed rows across organizations", async () => {
  const pgc = await startTestPostgres();
  containers.push(pgc);
  const { db, owner, destroy } = await legacyDatabase(pgc.url);
  const old = db as unknown as Kysely<CollabDatabase & { event_outbox: LegacyOutbox }>;
  try {
    for (const name of [
      "0001_init.sql",
      "0002_item_watchers.sql",
      "0003_item_due_date.sql",
      "0004_org_scope.sql",
    ])
      await runCutoverMigration(owner, name);
    const row = (orgId: string) => ({
      org_id: orgId,
      type: "item.created",
      subject: JSON.stringify({ kind: "item", id: "item", title: "Example" }),
      actor: JSON.stringify({ accountId: "account" }),
      dedupe_key: "creation",
    });
    const deliveredAt = new Date();
    await old
      .insertInto("event_outbox")
      .values([
        { ...row("delivered-org"), emitted_at: deliveredAt },
        row("pending-org"),
        { ...row("failed-org"), emitted_at: deliveredAt, failed_at: deliveredAt },
      ])
      .execute();

    const constraint = () =>
      sql<{ convalidated: boolean }>`
      SELECT convalidated FROM pg_catalog.pg_constraint
      WHERE conrelid = 'plugin_collab.event_outbox'::regclass AND conname = 'event_outbox_drained'
    `.execute(db);

    await expect(migrate(pgc.url)).rejects.toThrow(/event_outbox_drained/);
    const journal = () =>
      sql<{ name: string }>`SELECT name FROM plugin_collab._migrations`.execute(db);
    expect((await journal()).rows.map((row) => row.name)).not.toContain(guard);
    expect((await constraint()).rows).toEqual([]);
    await old
      .updateTable("event_outbox")
      .where("org_id", "=", "pending-org")
      .set({ emitted_at: deliveredAt })
      .execute();
    // Even a failed row with a delivery timestamp blocks activation.
    await expect(runCutoverMigration(owner, guard)).rejects.toThrow(/event_outbox_drained/);
    expect((await constraint()).rows).toEqual([]);

    await old
      .updateTable("event_outbox")
      .where("org_id", "=", "failed-org")
      .set({ failed_at: null })
      .execute();
    const project = await db
      .insertInto("projects")
      .values({
        org_id: "pending-org",
        key: "OPS",
        name: "Operations",
        owner_account_id: "owner",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("items")
      .values({
        org_id: "pending-org",
        project_id: project.id,
        number: 1,
        type: "task",
        title: "Decision",
        status_key: "todo",
        requester_account_id: "owner",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await sql`
      INSERT INTO plugin_collab.decisions
        (org_id, item_id, kind, asker, addressee_account_id, question,
        inbox_item_ids, inbox_by_account, notified_at, reminded_at, escalated_at)
      VALUES ('pending-org', ${item.id}, 'question', '{"accountId":"owner"}',
        'owner', 'Proceed?', ARRAY['legacy-notify', 'legacy-remind', 'unmapped'],
        '{"owner":{"notify":"legacy-notify","remind":"legacy-remind"}}', now(), now(), now())
    `.execute(db);
    await migrate(pgc.url);
    expect((await journal()).rows.map((row) => row.name)).toEqual(
      expect.arrayContaining([guard, "0006_decision_inbox_posts.sql", contract]),
    );
    expect(
      (await sql`SELECT to_regclass('plugin_collab.event_outbox') AS name`.execute(db)).rows,
    ).toEqual([{ name: null }]);
    const decision = await db.selectFrom("decisions").selectAll().executeTakeFirstOrThrow();
    expect(decision.inbox_posts).toEqual([
      { accountId: "owner", itemId: "legacy-notify", step: "notify" },
      { accountId: "owner", itemId: "legacy-remind", step: "remind" },
    ]);
    expect(decision.inbox_item_ids).toEqual(["legacy-notify", "legacy-remind", "unmapped"]);
    expect(decision.inbox_escalated).toBe(true);
  } finally {
    await destroy();
  }
});

it("contracts a journaled 0006 deployment with settled events and retains live decision state", async () => {
  const pgc = await startTestPostgres();
  containers.push(pgc);
  const { db, owner, destroy } = await legacyDatabase(pgc.url);
  try {
    await sql`CREATE TABLE plugin_collab._migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`.execute(owner);
    for (const name of [
      "0001_init.sql",
      "0002_item_watchers.sql",
      "0003_item_due_date.sql",
      "0004_org_scope.sql",
      guard,
      "0006_decision_inbox_posts.sql",
    ]) {
      await runCutoverMigration(owner, name, true);
    }
    await sql`INSERT INTO plugin_collab.event_outbox (org_id, type, subject, dedupe_key, actor, emitted_at)
      VALUES ('old-org', 'item.created', '{}'::jsonb, 'delivered', '{"accountId":"a"}'::jsonb, now())`.execute(
      db,
    );
    await expect(
      sql`INSERT INTO plugin_collab.event_outbox (org_id, type, subject, dedupe_key, actor)
      VALUES ('old-org', 'item.created', '{}'::jsonb, 'pending', '{"accountId":"a"}'::jsonb)`.execute(
        db,
      ),
    ).rejects.toThrow(/event_outbox_drained/);
    const project = await db
      .insertInto("projects")
      .values({ org_id: "old-org", key: "OPS", name: "Operations", owner_account_id: "owner" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("items")
      .values({
        org_id: "old-org",
        project_id: project.id,
        number: 1,
        type: "task",
        title: "Decision",
        status_key: "todo",
        requester_account_id: "owner",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await sql`
      INSERT INTO plugin_collab.activity (org_id, item_id, actor, kind, watcher_recipients)
      VALUES ('old-org', ${item.id}, '{"accountId":"owner"}', 'commented', ARRAY['watcher'])
    `.execute(db);
    const retained = () =>
      sql`
      SELECT to_regclass('plugin_collab.event_outbox') AS outbox,
        EXISTS(SELECT 1 FROM plugin_collab._migrations WHERE name = ${contract}) AS contracted
    `.execute(db);
    await expect(migrate(pgc.url)).rejects.toThrow(/collab_legacy_watcher_notices_drained/);
    expect((await retained()).rows).toEqual([
      { outbox: "plugin_collab.event_outbox", contracted: false },
    ]);
    await sql`UPDATE plugin_collab.activity SET notified_at = now() WHERE item_id = ${item.id}`.execute(
      db,
    );

    // A durable release's activity has no watcher snapshot even for kinds once owing a notice.
    await sql`
      INSERT INTO plugin_collab.activity (org_id, item_id, actor, kind)
      VALUES ('old-org', ${item.id}, '{"accountId":"owner"}', 'assigned')
    `.execute(db);
    await sql`
      INSERT INTO plugin_collab.decisions
        (org_id, item_id, kind, asker, addressee_account_id, question, reminded_at)
      VALUES ('old-org', ${item.id}, 'question', '{"accountId":"owner"}', 'owner', 'Proceed?', now())
    `.execute(db);
    await expect(migrate(pgc.url)).rejects.toThrow(/collab_legacy_decision_followups_drained/);
    await sql`UPDATE plugin_collab.decisions SET notified_at = now(), reminded_at = NULL WHERE item_id = ${item.id}`.execute(
      db,
    );
    await expect(migrate(pgc.url)).rejects.toThrow(/collab_legacy_decision_followups_drained/);
    expect((await retained()).rows).toEqual([
      { outbox: "plugin_collab.event_outbox", contracted: false },
    ]);
    await sql`UPDATE plugin_collab.decisions SET reminded_at = now() WHERE item_id = ${item.id}`.execute(
      db,
    );
    await migrate(pgc.url);
    const journal = await sql<{ name: string }>`
      SELECT name FROM plugin_collab._migrations WHERE name = ${contract}
    `.execute(db);
    expect(journal.rows).toEqual([{ name: contract }]);
    expect(await db.selectFrom("decisions").select("state").execute()).toEqual([{ state: "open" }]);
    expect(await db.selectFrom("activity").select("kind").orderBy("kind").execute()).toEqual([
      { kind: "assigned" },
      { kind: "commented" },
    ]);

    const { rows } = await sql<{ table_name: string; column_name: string }>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = ${SCHEMA} AND table_name IN ('activity', 'decisions', 'event_outbox')
    `.execute(db);
    expect(rows.some((r) => r.table_name === "event_outbox")).toBe(false);
    const retired = [
      "notified_at",
      "watcher_recipients",
      "reminded_at",
      "escalated_at",
      "inbox_by_account",
    ];
    expect(rows.filter((r) => retired.includes(r.column_name))).toEqual([]);
    expect(rows.filter((r) => r.table_name === "decisions").map((r) => r.column_name)).toEqual(
      expect.arrayContaining([
        "inbox_item_ids",
        "stale_inbox_item_ids",
        "inbox_posts",
        "address_gen",
        "state",
      ]),
    );
  } finally {
    await destroy();
  }
});

it("refuses activation when the post-contract policy or ownership drifts", async () => {
  const pgc = await startTestPostgres();
  containers.push(pgc);
  const { db, destroy } = pluginDb(pgc.url);
  try {
    await sql`CREATE SCHEMA plugin_collab`.execute(db);
    for (const name of [
      "0001_init.sql",
      "0002_item_watchers.sql",
      "0003_item_due_date.sql",
      "0004_org_scope.sql",
      guard,
      "0006_decision_inbox_posts.sql",
      contract,
    ])
      await runCutoverMigration(db, name);
    const activation = cutoverSql("0008_enable_org_rls.sql");
    const expected = /canonical org_scope policy/;
    const cases = [
      [
        "DROP POLICY org_scope ON projects; CREATE POLICY org_scope ON projects FOR UPDATE USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        expected,
      ],
      [
        "DROP POLICY org_scope ON projects; CREATE POLICY org_scope ON projects AS RESTRICTIVE USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))",
        expected,
      ],
      ["CREATE POLICY unexpected ON projects USING (true)", expected],
      ["ALTER TABLE projects ALTER COLUMN org_id DROP NOT NULL", expected],
      [
        "CREATE ROLE foreign_collab_owner; ALTER TABLE projects OWNER TO foreign_collab_owner",
        expected,
      ],
      [
        "CREATE TABLE event_outbox (org_id text)",
        /event_outbox is still present.*Drain it.*0007_drop_legacy_delivery\.sql.*rc\.11/,
      ],
    ] as const;
    for (const [drift, message] of cases) {
      await expect(
        db.transaction().execute(async (tx) => {
          await sql`SET LOCAL search_path TO plugin_collab, public`.execute(tx);
          await sql.raw(drift).execute(tx);
          await sql.raw(activation).execute(tx);
        }),
        drift,
      ).rejects.toThrow(message);
    }
    await runCutoverMigration(db, "0008_enable_org_rls.sql");
  } finally {
    await destroy();
  }
});
