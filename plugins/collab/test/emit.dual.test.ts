import { fileURLToPath } from "node:url";
import {
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  type Harness,
  kernelDb,
  replicaOf,
  startTestPostgres,
  startTestRedis,
  TEST_PASSWORD,
  type TestContainer,
  waitFor,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Collab effects are delivered by the kernel relay across replica loss. */
const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const COLLAB = fileURLToPath(new URL("../src/index.ts", import.meta.url));
/** The scripted model provider (a devDependency), as in the other kernel tests. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";

let pgc: TestContainer;
let rdc: TestContainer;
let h: Harness | undefined;
let raw: ReturnType<typeof createDb> | undefined;

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
}, 120_000);
afterAll(async () => {
  await raw?.destroy();
  await h?.stop();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

type Json = Record<string, unknown>;

describe("collab durable effects (dual replica)", () => {
  it("delivers the committed event once across loss of its writer", async () => {
    h = await createDualReplicaHarness({
      resolveFrom: PLUGIN_DIR,
      extensions: [MODEL_FAKE, COLLAB],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      config: { auth: { cookieSecure: false } },
    });
    const harness = h;
    raw = createDb(harness.dbUrl, 3);
    const db = kernelDb(raw);
    const outbox = raw.withSchema("plugin_collab");

    let cookie = "";
    const at = async (i: 0 | 1, method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${harness.replicas[i].port}${path}`, {
        method,
        headers: {
          "x-capybara-csrf": "1",
          ...(cookie !== "" && { cookie }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      expect(replicaOf(res)).toBe(i);
      const text = await res.text();
      return { status: res.status, json: (text === "" ? {} : JSON.parse(text)) as Json };
    };

    const ownerId = await createLocalAccount(db, "owner");
    const signedIn = await harness.requestTo(0, "/api/v1/auth/login", {
      method: "POST",
      headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
      body: JSON.stringify({ login: "owner", password: TEST_PASSWORD }),
    });
    expect(signedIn.status).toBe(200);
    await signedIn.body?.cancel();
    cookie = signedIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    const org = await at(0, "POST", "/api/v1/orgs", { name: "Acme" });
    const orgId = (org.json.org as { id: string }).id;
    const base = `/api/v1/orgs/${orgId}`;
    const en = await at(1, "PUT", `${base}/extensions/collab`, { enabled: true });
    expect(en.status, JSON.stringify(en.json)).toBe(200);
    const action = async (i: 0 | 1, actionId: string, payload: Json) => {
      const res = await at(i, "POST", `${base}/ui/actions/collab/projects`, {
        actionId,
        payload,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.toast, JSON.stringify(res.json)).toBeUndefined();
    };

    await action(1, "project.create", { key: "OPS", name: "Operations" });
    const listed = await at(1, "POST", `${base}/ui/query/collab/projects`, {
      query: "projects.list",
    });
    const projectId = (listed.json.data as { projects: { id: string }[] }).projects[0]?.id;
    if (!projectId) throw new Error("project missing");

    await action(0, "item.create", {
      projectId,
      type: "task",
      title: "Rotate keys",
      responsibleAccountId: ownerId,
    });
    const items = await outbox
      .selectFrom("items")
      .select("id")
      .where("org_id", "=", orgId)
      .execute();
    expect(items).toHaveLength(1);
    const key = `item.created-${items[0]?.id}-1`;
    await harness.kill(0);
    const events = () =>
      db
        .selectFrom("trigger_events")
        .select([sql<number>`count(*)::int`.as("n")])
        .where("org_id", "=", orgId)
        .where("plugin", "=", "collab")
        .where("dedupe_key", "=", key)
        .executeTakeFirstOrThrow();
    await waitFor(async () => (await events()).n === 1, 30_000, "the committed trigger effect");
    expect(await events()).toEqual({ n: 1 });
    const receipt = await sql`
      SELECT effect_key FROM capybara.extension_effect_receipts
      WHERE org_id = ${orgId} AND plugin = 'collab' AND kind = 'trigger' AND effect_key = ${key}
    `.execute(outbox);
    expect(receipt.rows).toEqual([{ effect_key: key }]);
    expect(
      (await sql`SELECT to_regclass('plugin_collab.event_outbox') AS name`.execute(outbox)).rows,
    ).toEqual([{ name: null }]);
  }, 240_000);
});
