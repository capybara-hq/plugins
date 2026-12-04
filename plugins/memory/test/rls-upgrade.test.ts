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

it("upgrades rc.8 graph rows and refuses a cross-org neighbor", async () => {
  const pg = await startTestPostgres();
  const admin = createDb(pg.url, 1);
  let owner: ReturnType<typeof createDb> | undefined;
  try {
    const { db: configDb } = testKernelConfig(
      { pg: pg.url, redis: "redis://127.0.0.1:6379" },
      { db: { url: pg.url, rls: "enforce" }, extensions: [] },
    );
    await prepareRlsTestDb(configDb);
    await sql`CREATE SCHEMA plugin_memory AUTHORIZATION capybara_owner`.execute(admin);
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
        await sql`SET LOCAL search_path TO plugin_memory, public`.execute(tx);
        await sql.raw(readFileSync(new URL(name, migrations), "utf8")).execute(tx);
      });
    };
    await apply(1);
    await apply(2);
    const db = ownerDb.withSchema("plugin_memory");
    const addMemory = async (org: string, path: string) =>
      (
        await db
          .insertInto("memories")
          .values({
            org_id: org,
            path,
            agent_id: "agent",
            account_id: "account",
            type: "user",
            description: "",
            body: "",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const source = await addMemory("a", "source");
    const target = await addMemory("a", "target");
    const sibling = await addMemory("b", "sibling");
    await db.insertInto("memory_links").values({ memory_id: source, to_path: "target" }).execute();
    await db
      .insertInto("memory_neighbors")
      .values([
        { memory_id: source, neighbor_id: target, score: 1 },
        { memory_id: source, neighbor_id: sibling, score: 1 },
      ])
      .execute();

    await apply(3);
    await apply(4);
    await expect(apply(5)).rejects.toThrow(
      /0 unowned links and 1 unowned or cross-org neighbors.*plugin_memory\.memories/,
    );
    expect(await db.selectFrom("memory_links").select("org_id").execute()).toEqual([
      { org_id: null },
    ]);
    await db.deleteFrom("memory_neighbors").where("neighbor_id", "=", sibling).execute();
    await apply(5);
    await apply(6);
    expect(await db.selectFrom("memory_links").select("org_id").execute()).toEqual([
      { org_id: "a" },
    ]);
    expect(await db.selectFrom("memory_neighbors").select("org_id").execute()).toEqual([
      { org_id: "a" },
    ]);
  } finally {
    await owner?.destroy();
    await admin.destroy();
    await pg.stop();
  }
});
