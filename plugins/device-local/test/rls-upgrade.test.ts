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

it("backfills binding ownership and refuses orphan and mismatched bindings", async () => {
  const pg = await startTestPostgres();
  const admin = createDb(pg.url, 1);
  let owner: ReturnType<typeof createDb> | undefined;
  try {
    const { db: configDb } = testKernelConfig(
      { pg: pg.url, redis: "redis://127.0.0.1:6379" },
      { db: { url: pg.url, rls: "enforce" }, extensions: [] },
    );
    await prepareRlsTestDb(configDb);
    await sql`CREATE SCHEMA plugin_device_local AUTHORIZATION capybara_owner`.execute(admin);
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
        await sql`SET LOCAL search_path TO plugin_device_local, public`.execute(tx);
        await sql.raw(readFileSync(new URL(name, migrations), "utf8")).execute(tx);
      });
    };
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
    await apply(9);
    expect(
      await db
        .selectFrom("bindings")
        .select(["device_id", "org_id"])
        .orderBy("device_id")
        .execute(),
    ).toEqual([
      { device_id: "mismatched", org_id: "a" },
      { device_id: "normal", org_id: "a" },
    ]);
  } finally {
    await owner?.destroy();
    await admin.destroy();
    await pg.stop();
  }
});
