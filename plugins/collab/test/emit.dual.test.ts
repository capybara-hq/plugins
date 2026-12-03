import { fileURLToPath } from "node:url";
import {
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  type Harness,
  kernelDb,
  prepareRlsTestDb,
  replicaOf,
  startTestPostgres,
  startTestRedis,
  TEST_PASSWORD,
  type TestContainer,
  testKernelConfig,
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

/** Provision the released split-role handoff in the disposable database before replicas start. */
async function prepareDatabase(url: string) {
  const config = testKernelConfig(
    { pg: url, redis: rdc.url },
    { db: { url, rls: "enforce" }, extensions: [] },
  );
  await prepareRlsTestDb(config.db);
  const admin = createDb(url, 1);
  try {
    await sql`
      create schema plugin_collab authorization capybara_extensions;
      create table plugin_collab._capybara_effect_handoff (
        id uuid primary key,
        created_at timestamptz not null default pg_catalog.now(),
        attempts integer not null default 0,
        last_error text,
        parked_at timestamptz,
        next_attempt_at timestamptz not null default pg_catalog.now(),
        envelope jsonb not null check (pg_catalog.octet_length(envelope::text) <= 131500)
      );
      grant insert (id, envelope) on plugin_collab._capybara_effect_handoff to capybara_extensions;
      grant usage on schema plugin_collab to capybara_runtime;
      grant select, delete on plugin_collab._capybara_effect_handoff to capybara_runtime;
      grant update (attempts, last_error, next_attempt_at, parked_at)
        on plugin_collab._capybara_effect_handoff to capybara_runtime
    `.execute(admin);
  } finally {
    await admin.destroy();
  }
}

describe("collab durable effects (dual replica)", () => {
  it("delivers each organization's committed events and notices after the writer dies", async () => {
    h = await createDualReplicaHarness({
      resolveFrom: PLUGIN_DIR,
      extensions: [MODEL_FAKE, COLLAB],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      // Hold worker startup until after the writes commit and their API replica is gone.
      roles: [["api"], ["api"]],
      config: { auth: { cookieSecure: false }, db: { rls: "enforce" } },
      beforeStart: prepareDatabase,
    });
    const harness = h;
    raw = createDb(harness.dbUrl, 3);
    const db = kernelDb(raw);
    const collab = raw.withSchema("plugin_collab");
    const { rows: policies } = await sql<{ tablename: string }>`
      select tablename from pg_catalog.pg_policies
      where schemaname = 'plugin_collab' and policyname = 'org_scope'
      order by tablename
    `.execute(raw);
    expect(policies.map(({ tablename }) => tablename)).toEqual([
      "activity",
      "artifacts",
      "comments",
      "decisions",
      "item_links",
      "item_types",
      "item_watchers",
      "items",
      "project_members",
      "projects",
      "statuses",
      "workflows",
    ]);
    for (const { tablename } of policies) {
      const table = sql.table(`plugin_collab.${tablename}`);
      await sql`alter table ${table} enable row level security`.execute(raw);
      await sql`alter table ${table} force row level security`.execute(raw);
    }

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

    await createLocalAccount(db, "owner");
    const assignee = await createLocalAccount(db, "assignee");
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

    const action = (org: string, replica: 0 | 1, actionId: string, payload: Json) =>
      at(replica, "POST", `/api/v1/orgs/${org}/ui/actions/collab/projects`, { actionId, payload });
    const ok = async (org: string, replica: 0 | 1, actionId: string, payload: Json) => {
      const response = await action(org, replica, actionId, payload);
      expect(response.status, JSON.stringify(response.json)).toBe(200);
      expect(response.json.toast, JSON.stringify(response.json)).toBeUndefined();
    };
    const tenant = async (name: string) => {
      const org = await at(0, "POST", "/api/v1/orgs", { name });
      const orgId = (org.json.org as { id: string }).id;
      const base = `/api/v1/orgs/${orgId}`;
      // Seed the same assignee in both organizations so the effect's org determines its delivery.
      await db
        .insertInto("memberships")
        .values({ org_id: orgId, account_id: assignee, role: "member" })
        .execute();
      const enabled = await at(1, "PUT", `${base}/extensions/collab`, { enabled: true });
      expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
      await ok(orgId, 1, "project.create", { key: "OPS", name });
      const listed = await at(1, "POST", `${base}/ui/query/collab/projects`, {
        query: "projects.list",
      });
      expect(listed.status, JSON.stringify(listed.json)).toBe(200);
      const projects = (listed.json.data as { projects: { id: string; name: string }[] }).projects;
      expect(projects).toMatchObject([{ name }]);
      const projectId = projects[0]?.id;
      if (!projectId) throw new Error("Project missing");
      await ok(orgId, 1, "member.add", { projectId, accountId: assignee, role: "member" });
      await ok(orgId, 0, "item.create", {
        projectId,
        type: "task",
        title: `Rotate ${name} keys`,
        responsibleAccountId: assignee,
      });
      const items = await collab
        .selectFrom("items")
        .select("id")
        .where("org_id", "=", orgId)
        .execute();
      expect(items).toHaveLength(1);
      const itemId = items[0]?.id;
      const created = await collab
        .selectFrom("activity")
        .select("id")
        .where("org_id", "=", orgId)
        .where("item_id", "=", itemId)
        .where("kind", "=", "created")
        .executeTakeFirstOrThrow();
      return {
        orgId,
        projectId,
        name,
        trigger: `item.created-${itemId}-1`,
        notice: `collab.assigned-${itemId}-${created.id}`,
      };
    };
    const a = await tenant("Collab Alpha");
    const b = await tenant("Collab Beta");
    const pending = async () =>
      (await sql`select id from plugin_collab._capybara_effect_handoff order by id`.execute(collab))
        .rows;
    const before = await pending();
    expect(before.length).toBeGreaterThanOrEqual(4);
    const foreign = await action(a.orgId, 0, "item.create", {
      projectId: b.projectId,
      type: "task",
      title: "Foreign write",
      responsibleAccountId: assignee,
    });
    expect(foreign.json.toast, JSON.stringify(foreign.json)).toBeDefined();
    expect(await pending()).toEqual(before);
    expect(await collab.selectFrom("items").select("id").execute()).toHaveLength(2);

    const events = () =>
      db
        .selectFrom("trigger_events")
        .select(["org_id", "dedupe_key"])
        .where("plugin", "=", "collab")
        .where("dedupe_key", "in", [a.trigger, b.trigger])
        .orderBy("dedupe_key")
        .execute();
    const notices = () =>
      db
        .selectFrom("inbox_items")
        .select(["org_id", "dedupe_key", "title"])
        .where("plugin", "=", "collab")
        .where("account_id", "=", assignee)
        .where("dedupe_key", "in", [a.notice, b.notice])
        .orderBy("dedupe_key")
        .execute();
    expect(await events()).toEqual([]);
    expect(await notices()).toEqual([]);
    await harness.kill(0);
    await harness.startExtraReplica(["worker"]);
    await waitFor(
      async () => (await pending()).length === 0,
      30_000,
      "the surviving deployment to settle both organizations' effects",
    );
    expect(await events()).toEqual(
      expect.arrayContaining([
        { org_id: a.orgId, dedupe_key: a.trigger },
        { org_id: b.orgId, dedupe_key: b.trigger },
      ]),
    );
    expect(await events()).toHaveLength(2);
    expect(await notices()).toEqual(
      expect.arrayContaining([
        { org_id: a.orgId, dedupe_key: a.notice, title: expect.stringContaining(a.name) },
        { org_id: b.orgId, dedupe_key: b.notice, title: expect.stringContaining(b.name) },
      ]),
    );
    expect(await notices()).toHaveLength(2);
    const receipts = await sql`
      select org_id, effect_key from capybara.extension_effect_receipts
      where plugin = 'collab' and kind = 'trigger' and effect_key in (${a.trigger}, ${b.trigger})
    `.execute(collab);
    expect(receipts.rows).toHaveLength(2);
    expect(receipts.rows).toEqual(
      expect.arrayContaining([
        { org_id: a.orgId, effect_key: a.trigger },
        { org_id: b.orgId, effect_key: b.trigger },
      ]),
    );
    expect((await sql`select to_regclass('plugin_collab.event_outbox') as name`.execute(collab)).rows)
      .toEqual([{ name: null }]);
  }, 240_000);
});
