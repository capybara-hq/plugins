import { fileURLToPath } from "node:url";
import {
  type ConversationEvent,
  createAgent,
  createConversation,
  createDb,
  createLocalAccount,
  createOrg,
  enableModelProviders,
  enableOrgExtension,
  eventsOf,
  kernelDb,
  login,
  postMessage,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  type TestKernel,
  testExtensionDbUrl,
  testKernelConfig,
  waitForTerminal,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * todo through a real kernel (one in-process kernel, model-fake scripting the tool call): the
 * `tasks-panel` view (and its old alias `tasks`) the kernel serves after `plugin__todo__write` shows the in-progress item by its activeForm,
 * the badge counts completed items, and the bilingual display summary lands in the tool_result
 * event while the model sees the rendered list. The kernel side of views (routes, invalidation, the
 * summary staying out of model requests) is tested in core on the fake `fake-tools-ui`.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const TODO = fileURLToPath(new URL("../src/index.ts", import.meta.url));
/** The scripted model provider (a devDependency): `tool:<key>:<json>` makes it call a tool. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = testKernelConfig(
    { pg: pgc.url, redis: rd.url },
    {
      db: { url: pgc.url, rls: "enforce" },
      extensions: [MODEL_FAKE, TODO],
      roles: ["api", "worker"],
    },
  );
  await registerTestExtensionNames(["todo", "model-fake"]);
  k = await startTestKernel(
    { ...config, db: await prepareRlsTestDb(config.db) },
    { resolveFrom: PLUGIN_DIR },
  );
  raw = createDb(pgc.url, 3);
  const policy = await sql`
    SELECT p.tablename, p.policyname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_catalog.pg_policies p
    JOIN pg_catalog.pg_class c ON c.oid = to_regclass(format('%I.%I', p.schemaname, p.tablename))
    WHERE p.schemaname = 'plugin_todo' AND p.policyname = 'org_scope'
    ORDER BY p.tablename`.execute(raw);
  expect(policy.rows).toEqual([
    {
      tablename: "snapshots",
      policyname: "org_scope",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      tablename: "todos",
      policyname: "org_scope",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);
}, 120_000);

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("todo in a kernel", () => {
  it("the tasks view shows the in-progress item by its activeForm; the summary is in tool_result", async () => {
    const db = kernelDb(raw);
    await createLocalAccount(db, "owner");
    const owner = await login(k, "owner");
    const orgId = await createOrg(owner);
    await enableModelProviders(owner, orgId, ["model-fake"]);
    await enableOrgExtension(owner, orgId, "todo");
    const agentId = await createAgent(owner, orgId, {
      disabledTools: [],
    });
    const convId = await createConversation(owner, orgId, agentId);
    const view = async (id = "tasks-panel") => {
      const res = await owner({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/ui/views/todo/${id}?conversationId=${convId}&locale=en`,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as {
        view: { badge?: string; blocks: { type: string; items?: unknown[] }[] };
      };
    };
    // before the first write: no badge, and the section is an empty view (not drawn by the host)
    expect((await view()).view.badge).toBeUndefined();
    expect((await view("tasks-section")).view).toEqual({ blocks: [] });

    const todos = {
      todos: [
        { content: "Plan", status: "completed", activeForm: "Planning" },
        { content: "Build", status: "in_progress", activeForm: "Building" },
        { content: "Ship", status: "pending", activeForm: "Shipping" },
      ],
    };
    await postMessage(owner, orgId, convId, `tool:plugin__todo__write:${JSON.stringify(todos)}`);
    await waitForTerminal(db, convId, 1, 20_000);

    const after = (await view()).view;
    expect(after.badge).toBe("1/3");
    expect(after.blocks).toEqual([
      {
        type: "checklist",
        items: [
          { text: "Plan", status: "completed", id: "0" },
          { text: "Building", status: "in_progress", id: "1" },
          { text: "Ship", status: "pending", id: "2" },
        ],
      },
    ]);
    expect((await view("tasks-section")).view.badge).toBe("1/3");
    expect((await view("tasks-card")).view.badge).toBe("1/3");

    const result = (await eventsOf(db, convId)).find(
      (e): e is Extract<ConversationEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.payload).toMatchObject({
      toolKey: "plugin__todo__write",
      isError: false,
      content: "Todo list updated (3 items):\n[x] Plan\n[>] Building\n[ ] Ship",
      display: { summary: { zh: "更新待办（3 项）", en: "Updated todos (3 items)" } },
      // the pinned card records the views' badge: a finished run's process head shows it
      card: { plugin: "todo", view: "tasks-card", key: expect.any(String), badge: "1/3" },
    });

    // a second write: the first call's card still shows the list as of that call (review M1)
    const next = { todos: todos.todos.map((t) => ({ ...t, status: "completed" })) };
    await postMessage(owner, orgId, convId, `tool:plugin__todo__write:${JSON.stringify(next)}`);
    await waitForTerminal(db, convId, 2, 20_000);
    expect((await view()).view.badge).toBe("3/3");
    const first = result?.payload as { callId: string; card: { key: string } };
    const card = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/ui/views/todo/tasks-card?conversationId=${convId}&locale=en&callId=${encodeURIComponent(first.callId)}&key=${encodeURIComponent(first.card.key)}`,
    });
    expect(card.statusCode, card.body).toBe(200);
    expect((card.json() as { view: { badge: string } }).view.badge).toBe("1/3");
  }, 60_000);

  it("keeps each organization's current and historical lists behind its conversation", async () => {
    const db = kernelDb(raw);
    const tenant = async (name: string) => {
      await createLocalAccount(db, name);
      const req = await login(k, name);
      const org = await createOrg(req, name);
      await enableModelProviders(req, org, ["model-fake"]);
      await enableOrgExtension(req, org, "todo");
      const agent = await createAgent(req, org, { disabledTools: [] });
      return { req, org, conversation: await createConversation(req, org, agent), name };
    };
    const [a, b] = await Promise.all([tenant("todo-alpha"), tenant("todo-beta")]);
    const saved = async (scope: typeof a, version: number) => {
      const label = `${scope.name} list ${version}`;
      const todos = [{ content: label, status: "pending", activeForm: label }];
      await postMessage(
        scope.req,
        scope.org,
        scope.conversation,
        `tool:plugin__todo__write:${JSON.stringify({ todos })}`,
      );
      await waitForTerminal(db, scope.conversation, version, 20_000);
      const results = (await eventsOf(db, scope.conversation)).filter(
        (event): event is Extract<ConversationEvent, { type: "tool_result" }> =>
          event.type === "tool_result",
      );
      const payload = results.at(-1)?.payload;
      expect(payload).toMatchObject({ isError: false, card: { key: expect.any(String) } });
      return new URLSearchParams({ callId: payload?.callId ?? "", key: payload?.card?.key ?? "" });
    };
    const view = (
      scope: typeof a,
      contribution: string,
      conversation: string,
      card = new URLSearchParams(),
    ) => {
      const query = new URLSearchParams(card);
      query.set("conversationId", conversation);
      return scope.req({
        method: "GET",
        url: `/api/v1/orgs/${scope.org}/ui/views/todo/${contribution}?${query}`,
      });
    };

    const aCard = await saved(a, 1);
    const bCard = await saved(b, 1);
    await saved(a, 2);
    for (const [scope, sibling, card, siblingCard, version] of [
      [a, b, aCard, bCard, 2],
      [b, a, bCard, aCard, 1],
    ] as const) {
      const current = await view(scope, "tasks-panel", scope.conversation);
      expect(current.statusCode, current.body).toBe(200);
      expect(current.body).toContain(`${scope.name} list ${version}`);
      expect(current.body).not.toContain(sibling.name);
      const saved = await view(scope, "tasks-card", scope.conversation, card);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.body).toContain(`${scope.name} list 1`);
      const foreign = await view(scope, "tasks-panel", sibling.conversation);
      expect(foreign.statusCode, foreign.body).toBe(404);
      const foreignCard = await view(scope, "tasks-card", scope.conversation, siblingCard);
      expect(foreignCard.statusCode, foreignCard.body).toBe(404);
      const foreignWrite = await scope.req({
        method: "POST",
        url: `/api/v1/orgs/${scope.org}/conversations/${sibling.conversation}/messages`,
        payload: { text: 'tool:plugin__todo__write:{"todos":[]}' },
      });
      expect(foreignWrite.statusCode, foreignWrite.body).toBe(404);
    }
    const todoDb = createDb(await testExtensionDbUrl(pgc.url, "todo"), 1);
    try {
      const inScope = <T>(org: string, run: (tx: typeof todoDb) => Promise<T>) =>
        todoDb.transaction().execute(async (tx) => {
          await sql`SELECT set_config('capybara.rls', 'enforce', true),
            set_config('capybara.scope', ${org ? "org" : ""}, true),
            set_config('capybara.org_id', ${org}, true)`.execute(tx);
          return run(tx);
        });
      const visible = await inScope(b.org, async (tx) => {
        const snapshots = await sql`SELECT DISTINCT org_id FROM plugin_todo.snapshots
          WHERE org_id IN (${a.org}, ${b.org})`.execute(tx);
        const current = await sql`SELECT org_id FROM plugin_todo.todos
          WHERE conversation_id IN (${a.conversation}, ${b.conversation})`.execute(tx);
        const update = await sql`UPDATE plugin_todo.todos SET items = '[]'
          WHERE conversation_id = ${a.conversation}`.execute(tx);
        return {
          snapshots: snapshots.rows,
          current: current.rows,
          updated: update.numAffectedRows,
        };
      });
      expect(visible).toEqual({
        snapshots: [{ org_id: b.org }],
        current: [{ org_id: b.org }],
        updated: 0n,
      });
      const unscoped = await inScope("", (tx) =>
        sql`
        SELECT org_id FROM plugin_todo.todos
        UNION ALL
        SELECT org_id FROM plugin_todo.snapshots
      `.execute(tx),
      );
      expect(unscoped.rows).toEqual([]);
      await expect(
        inScope(a.org, (tx) =>
          sql`
        INSERT INTO plugin_todo.todos (conversation_id, items, org_id)
        VALUES ('denied', '[]', ${b.org})
      `.execute(tx),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await todoDb.destroy();
    }
    const deleted = await a.req({
      method: "DELETE",
      url: `/api/v1/orgs/${a.org}/conversations/${a.conversation}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    const retired = await view(a, "tasks-card", a.conversation, aCard);
    expect(retired.statusCode, retired.body).toBe(404);
    const live = await view(b, "tasks-card", b.conversation, bCard);
    expect(live.statusCode, live.body).toBe(200);
    expect(live.body).toContain(`${b.name} list 1`);
  }, 120_000);
});
