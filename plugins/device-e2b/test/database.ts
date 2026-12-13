import { readFileSync } from "node:fs";
import { createDb, startTestPostgres } from "@capybara-hq/testing";
import { afterAll, beforeAll } from "vitest";

/** One isolated database for this file, shared by fresh provider objects. */
export function historyDatabase() {
  let pg: Awaited<ReturnType<typeof startTestPostgres>>;
  let db: ReturnType<typeof createDb>;
  const pools: ReturnType<typeof createDb>[] = [];
  beforeAll(async () => {
    pg = await startTestPostgres();
    const migration = [
      "0001_command_history.sql",
      "0002_command_fences.sql",
      "0003_stop_receipts_and_cleanup.sql",
    ]
      .map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"))
      .join("\n");
    const admin = createDb(pg.url, 1, undefined, {
      onConnect: async (c) => {
        await c.query(
          "CREATE SCHEMA plugin_device_e2b; SET search_path TO plugin_device_e2b,public;",
        );
        await c.query(migration);
        await c.query(migration);
        await c.query(
          "GRANT USAGE ON SCHEMA plugin_device_e2b TO pg_database_owner; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA plugin_device_e2b TO pg_database_owner;",
        );
      },
    });
    try {
      await admin.withSchema("plugin_device_e2b").selectFrom("instances").selectAll().execute();
    } finally {
      await admin.destroy();
    }
    db = createDb(pg.url, 4).withSchema("plugin_device_e2b");
  });
  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.destroy()));
    await db?.destroy();
    await pg?.stop();
  });
  return Object.assign(() => db, {
    // Exercise forced RLS without a cluster-wide role or a superuser bypass.
    org(orgId: string) {
      const pool = createDb(pg.url, 2, undefined, {
        onConnect: async (c) => {
          await c.query("SET ROLE pg_database_owner");
          await c.query(
            "SELECT set_config('capybara.rls','enforce',false),set_config('capybara.scope','org',false),set_config('capybara.org_id',$1,false)",
            [orgId],
          );
        },
      }).withSchema("plugin_device_e2b");
      pools.push(pool);
      return () => pool;
    },
  });
}
