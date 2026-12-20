import { readdirSync, readFileSync } from "node:fs";
import { createDb, startTestPostgres } from "@capybara-hq/testing";
import { expect, it } from "vitest";

it("preserves legacy tables and bindings during the expand release", async () => {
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
      await c.query("CREATE TABLE public.instances(id int)");
      for (let i = 0; i < 2; i++) for (const migration of files.slice(3)) await c.query(migration);
    },
  });
  try {
    const tables = await db.introspection.getTables();
    expect(
      tables
        .filter((t) => t.schema === "plugin_device_e2b")
        .map((t) => t.name)
        .sort(),
    ).toEqual(["commands", "instances", "stop_receipts"]);
    expect(
      await db
        .selectFrom("plugin_device_e2b.instances")
        .select(["sandbox_id", "device_name"])
        .execute(),
    ).toEqual([{ sandbox_id: "id", device_name: "cap-device-x" }]);
    expect(tables.some((t) => t.schema === "public" && t.name === "instances")).toBe(true);
  } finally {
    await db.destroy();
    await pg.stop();
  }
});
