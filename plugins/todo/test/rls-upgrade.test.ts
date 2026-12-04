import { readdirSync, readFileSync } from "node:fs";
import {
  createDb,
  prepareRlsTestDb,
  startTestPostgres,
  testKernelConfig,
  testMigrationUrl,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it } from "vitest";

it("backfills unambiguous lists and refuses conflicting or absent snapshot ownership", async () => {
  const pg = await startTestPostgres();
  const admin = createDb(pg.url, 1);
  let owner: ReturnType<typeof createDb> | undefined;
  try {
    const { db: configDb } = testKernelConfig(
      { pg: pg.url, redis: "redis://127.0.0.1:6379" },
      { db: { url: pg.url, rls: "enforce" }, extensions: [] },
    );
    await prepareRlsTestDb(configDb);
    await sql`CREATE SCHEMA plugin_todo AUTHORIZATION capybara_owner`.execute(admin);
    const ownerDb = createDb(await testMigrationUrl(pg.url), 1);
    owner = ownerDb;
    const migrations = new URL("../migrations/", import.meta.url);
    const files = readdirSync(migrations)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    const apply = async (number: number) => {
      const name = files[number - 1];
      if (!name?.startsWith(String(number).padStart(4, "0"))) {
        throw new Error(`Missing migration ${number}`);
      }
      await ownerDb.transaction().execute(async (tx) => {
        await sql`SET LOCAL search_path TO plugin_todo, public`.execute(tx);
        await sql.raw(readFileSync(new URL(name, migrations), "utf8")).execute(tx);
      });
    };
    for (let number = 1; number <= 4; number++) await apply(number);
    const db = ownerDb.withSchema("plugin_todo");
    await db
      .insertInto("todos")
      .values([
        { conversation_id: "adopt", items: "[]" },
        { conversation_id: "conflict", items: "[]" },
        { conversation_id: "missing", items: "[]" },
      ])
      .execute();
    await db
      .insertInto("snapshots")
      .values([
        { id: "adopt-a", conversation_id: "adopt", org_id: "a", items: "[]" },
        { id: "conflict-a", conversation_id: "conflict", org_id: "a", items: "[]" },
        { id: "conflict-b", conversation_id: "conflict", org_id: "b", items: "[]" },
      ])
      .execute();

    await expect(apply(5)).rejects.toThrow(/1 Todo lists disagree.*kernel conversation owner/);
    await db.deleteFrom("snapshots").where("id", "=", "conflict-b").execute();
    await expect(apply(5)).rejects.toThrow(/1 Todo lists lack.*kernel conversation owner/);
    const list = () =>
      db
        .selectFrom("todos")
        .select(["conversation_id", "org_id"])
        .orderBy("conversation_id")
        .execute();
    expect(await list()).toEqual([
      { conversation_id: "adopt", org_id: null },
      { conversation_id: "conflict", org_id: null },
      { conversation_id: "missing", org_id: null },
    ]);
    await db
      .updateTable("todos")
      .set({ org_id: "b" })
      .where("conversation_id", "=", "missing")
      .execute();
    await apply(5);
    await apply(6);
    expect(await list()).toEqual([
      { conversation_id: "adopt", org_id: "a" },
      { conversation_id: "conflict", org_id: "a" },
      { conversation_id: "missing", org_id: "b" },
    ]);
  } finally {
    await owner?.destroy();
    await admin.destroy();
    await pg.stop();
  }
});
