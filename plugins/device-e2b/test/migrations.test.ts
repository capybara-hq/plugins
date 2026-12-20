import { readdirSync, readFileSync } from "node:fs";
import { createDb, startTestPostgres } from "@capybara-hq/testing";
import { expect, it } from "vitest";

it("retires the legacy tables after upgrade and on replay without touching public tables", async () => {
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
    expect(tables.filter((t) => t.schema === "plugin_device_e2b")).toEqual([]);
    expect(tables.some((t) => t.schema === "public" && t.name === "instances")).toBe(true);
  } finally {
    await db.destroy();
    await pg.stop();
  }
});
