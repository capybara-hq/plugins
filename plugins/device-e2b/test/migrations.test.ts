import { readdirSync, readFileSync } from "node:fs";
import { createDb, startTestPostgres } from "@capybara-hq/testing";
import { expect, it } from "vitest";

it("drops legacy E2B tables with stranded rows and preserves public namesakes on replay", async () => {
  const dir = new URL("../migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((x) => x.endsWith(".sql"))
    .sort()
    .map((x) => readFileSync(new URL(x, dir), "utf8"));
  const pg = await startTestPostgres();
  const db = createDb(pg.url, 1, undefined, {
    onConnect: async (c) => {
      await c.query(
        "CREATE SCHEMA plugin_device_e2b; SET search_path TO plugin_device_e2b,public;",
      );
      await c.query(files.slice(0, 3).join("\n"));
      await c.query(
        "INSERT INTO instances(endpoint,sandbox_id,device_name) VALUES ('legacy','id','cap-device-x')",
      );
      for (const name of ["instances", "commands", "stop_receipts"]) {
        await c.query(`CREATE TABLE public.${name}(id int)`);
      }
      const contract = files.slice(3, 4).join("\n");
      await c.query(`UPDATE instances SET policy_cleanup = true, policy_writer = 'ticket',
        lifecycle = 'retiring'`);
      await c.query(`INSERT INTO commands(endpoint,sandbox_id,device_name,org_id,tag,background,disposition)
        VALUES ('legacy','id','cap-device-x','','tag',true,'pending'),
               ('legacy','id','cap-device-x','','unfinished',true,'admitted')`);
      await c.query("INSERT INTO stop_receipts VALUES ('legacy', 'id', 'tag')");
      await c.query(contract);
      await c.query(contract);
    },
  });
  try {
    const tables = await db.introspection.getTables();
    expect(tables.filter((t) => t.schema === "plugin_device_e2b")).toEqual([]);
    for (const name of ["instances", "commands", "stop_receipts"]) {
      expect(tables.some((t) => t.schema === "public" && t.name === name)).toBe(true);
    }
  } finally {
    await db.destroy();
    await pg.stop();
  }
});
