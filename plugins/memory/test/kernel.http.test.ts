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
  joinOrg,
  type KernelRequest,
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
  waitFor,
  waitForTerminal,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spiedRequests } from "./fixtures/request-spy.js";

/**
 * memory through a real kernel (one in-process kernel with the api and worker roles, model-fake
 * scripting the tool calls, `request-spy` recording each model request): a memory written in one
 * web conversation is in the next conversation's request as the `<plugin-context plugin="memory">`
 * system message; a group conversation gets neither the context nor the tools; with an embedding
 * model mapped to `memory.embed` the `memory-embed` queue embeds a memory written before the
 * mapping; removing the member and deleting the agent delete their rows (lifecycle hooks, delivered
 * through the kernel's outbox queue, so the test waits for the effect).
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const MEMORY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const SPY = fileURLToPath(new URL("./fixtures/request-spy.ts", import.meta.url));
/** The scripted model provider (a devDependency): `tool:<key>:<json>` makes it call a tool. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";
const CONTEXT_OPEN = '<plugin-context plugin="memory">';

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
      extensions: [MODEL_FAKE, MEMORY, SPY],
      roles: ["api", "worker"],
      extensionConfig: {
        "model-fake": { models: [{ id: "fake-1" }, { id: "fake-embed", kind: "embedding" }] },
      },
    },
  );
  await registerTestExtensionNames(["memory", "model-fake", "request-spy"]);
  k = await startTestKernel(
    { ...config, db: await prepareRlsTestDb(config.db) },
    { resolveFrom: PLUGIN_DIR },
  );
  raw = createDb(pgc.url, 3);
  const { rows } = await sql`
    SELECT p.tablename, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_catalog.pg_policies p
    JOIN pg_catalog.pg_class c ON c.oid = to_regclass(format('%I.%I', p.schemaname, p.tablename))
    WHERE p.schemaname = 'plugin_memory' AND p.policyname = 'org_scope'
    ORDER BY p.tablename
  `.execute(raw);
  expect(rows).toEqual(
    ["admin_access_log", "memories", "memory_links", "memory_neighbors", "owners"].map(
      (tablename) => ({ tablename, relrowsecurity: true, relforcerowsecurity: true }),
    ),
  );
}, 120_000);

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

interface Row {
  id: string;
  path: string;
  account_id: string;
  agent_id: string;
  embedding_model: string | null;
}

async function memories(orgId: string): Promise<Row[]> {
  const { rows } = await sql<Row>`
    SELECT id, path, account_id, agent_id, embedding_model FROM plugin_memory.memories
    WHERE org_id = ${orgId} ORDER BY path`.execute(raw);
  return rows;
}

async function owners(orgId: string): Promise<{ account_id: string; agent_id: string }[]> {
  const { rows } = await sql<{ account_id: string; agent_id: string }>`
    SELECT account_id, agent_id FROM plugin_memory.owners WHERE org_id = ${orgId}`.execute(raw);
  return rows;
}

type ToolResultEvent = Extract<ConversationEvent, { type: "tool_result" }>;

/** Posts a message, waits for the `n`-th run of the conversation, returns its last tool result. */
async function run(
  req: KernelRequest,
  orgId: string,
  convId: string,
  n: number,
  text: string,
): Promise<ToolResultEvent["payload"] | undefined> {
  const db = kernelDb(raw);
  await postMessage(req, orgId, convId, text);
  const ends = await waitForTerminal(db, convId, n, 20_000);
  expect(ends[n - 1]?.type).toBe("run_finished");
  const results = (await eventsOf(db, convId)).filter(
    (e): e is ToolResultEvent => e.type === "tool_result",
  );
  return results.at(-1)?.payload;
}

const tool = (name: string, input: unknown) =>
  `tool:plugin__memory__${name}:${JSON.stringify(input)}`;

const requestsOf = (convId: string) => spiedRequests().filter((r) => r.conversationId === convId);

describe("memory in a kernel", () => {
  it("indexes a memory into the next conversation, never in a group, embeds once mapped, and cleans up", async () => {
    const db = kernelDb(raw);
    await createLocalAccount(db, "owner", "Olivia");
    const owner = await login(k, "owner");
    const orgId = await createOrg(owner);
    await enableModelProviders(owner, orgId, ["model-fake"]);
    // memory is optional: off until the org switches it on
    await enableOrgExtension(owner, orgId, "memory");
    await enableOrgExtension(owner, orgId, "request-spy");
    const agentId = await createAgent(owner, orgId, { disabledTools: [] });

    // run 1: the model writes a memory (no embedding model mapped yet: saved without a vector)
    const first = await createConversation(owner, orgId, agentId);
    const written = await run(
      owner,
      orgId,
      first,
      1,
      tool("write", {
        path: "feedback/reply-in-chinese",
        description: "Reply in Chinese",
        body: "回复一律用中文。\nWhy: the member reads Chinese faster.",
      }),
    );
    expect(written).toMatchObject({
      toolKey: "plugin__memory__write",
      isError: false,
      content: "Created memory feedback/reply-in-chinese.md.",
    });
    expect(await memories(orgId)).toMatchObject([
      { path: "feedback/reply-in-chinese.md", embedding_model: null },
    ]);

    // run 2 in a new conversation: the request carries the index with that memory, and the tools
    const second = await createConversation(owner, orgId, agentId);
    await run(owner, orgId, second, 1, "echo:hi");
    const [req2] = requestsOf(second);
    const ctx2 = req2?.system.find((s) => s.includes(CONTEXT_OPEN));
    expect(ctx2).toContain("# Memory");
    expect(ctx2).toContain("- feedback/reply-in-chinese.md — Reply in Chinese");
    expect(req2?.tools).toEqual(expect.arrayContaining(["plugin__memory__view"]));

    // the memory page's server view, served by the kernel (the component's data)
    const page = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/ui/views/memory/overview?locale=en`,
    });
    expect(page.statusCode, page.body).toBe(200);
    expect((page.json() as { view: { data: unknown } }).view.data).toMatchObject({
      canAdmin: true,
      agents: [{ id: agentId, name: "Helper" }],
      selection: { agentId },
      nodes: [{ path: "feedback/reply-in-chinese.md", recalls: 0 }],
    });

    // a group conversation: neither the context nor the memory tools. (The kernel stores the
    // source at creation from the channel inbound; setting it here stands in for a fake IM group.)
    const group = await createConversation(owner, orgId, agentId);
    await sql`UPDATE capybara.conversations SET source = 'channel_group' WHERE id = ${group}`.execute(
      raw,
    );
    await run(owner, orgId, group, 1, "echo:hi");
    const [reqG] = requestsOf(group);
    expect(reqG).toBeDefined();
    expect(reqG?.system.some((s) => s.includes(CONTEXT_OPEN))).toBe(false);
    expect(reqG?.tools.some((t) => t.startsWith("plugin__memory__"))).toBe(false);
    const groupEvents = await eventsOf(db, group);
    expect(groupEvents.some((e) => e.type === "plugin_context")).toBe(false);

    // map memory.embed to model-fake's embedding model: a search finds the memory without a
    // vector and the memory-embed queue embeds it
    const mapped = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/model-purposes/memory.embed`,
      payload: { target: { model: { provider: "model-fake", model: "fake-embed" } } },
    });
    expect(mapped.statusCode, mapped.body).toBe(200);
    const found = await run(owner, orgId, second, 2, tool("search", { query: "中文" }));
    expect(found).toMatchObject({ isError: false });
    expect(found?.content).toContain("1. feedback/reply-in-chinese.md — Reply in Chinese");
    await waitFor(
      async () => (await memories(orgId))[0]?.embedding_model === "model-fake/fake-embed",
      20_000,
      "the memory-embed job",
    );
    // a write with the model mapped embeds within the call
    await run(
      owner,
      orgId,
      second,
      3,
      tool("write", { path: "user/role", description: "Backend lead", body: "Leads the team." }),
    );
    expect((await memories(orgId)).find((r) => r.path === "user/role.md")?.embedding_model).toBe(
      "model-fake/fake-embed",
    );

    // a member's memories with the same agent; removing the member deletes them only
    const mem = await joinOrg(k, owner, orgId, "mia", "member");
    const memConv = await createConversation(mem.req, orgId, agentId);
    await run(
      mem.req,
      orgId,
      memConv,
      1,
      tool("write", { path: "user/name", description: "Called Mia", body: "Mia." }),
    );
    expect((await memories(orgId)).filter((r) => r.account_id === mem.accountId)).toHaveLength(1);
    expect((await owners(orgId)).some((o) => o.account_id === mem.accountId)).toBe(true);
    const removed = await owner({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/members/${mem.accountId}`,
    });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    await waitFor(
      async () =>
        (await memories(orgId)).every((r) => r.account_id !== mem.accountId) &&
        (await owners(orgId)).every((o) => o.account_id !== mem.accountId),
      20_000,
      "the member's memories deleted",
    );
    expect((await memories(orgId)).map((r) => r.path)).toEqual([
      "feedback/reply-in-chinese.md",
      "user/role.md",
    ]);

    // deleting the agent deletes its memories (another agent's stay)
    const other = await createAgent(owner, orgId, { disabledTools: [] });
    const otherConv = await createConversation(owner, orgId, other);
    await run(
      owner,
      orgId,
      otherConv,
      1,
      tool("write", { path: "project/x", description: "Project X", body: "X." }),
    );
    const deleted = await owner({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
    });
    expect(deleted.statusCode, deleted.body).toBeLessThan(300);
    await waitFor(
      async () => (await memories(orgId)).every((r) => r.agent_id !== agentId),
      20_000,
      "the agent's memories deleted",
    );
    expect(await memories(orgId)).toMatchObject([{ path: "project/x.md", agent_id: other }]);
  }, 120_000);

  it("embeds, recalls and cleans memories independently in two organizations", async () => {
    const db = kernelDb(raw);
    const tenant = async (name: string) => {
      await createLocalAccount(db, name);
      const req = await login(k, name);
      const org = await createOrg(req, name);
      await enableModelProviders(req, org, ["model-fake"]);
      await enableOrgExtension(req, org, "memory");
      await enableOrgExtension(req, org, "request-spy");
      const agent = await createAgent(req, org, { disabledTools: [] });
      return { req, org, agent, name };
    };
    const [a, b] = await Promise.all([tenant("memory-alpha"), tenant("memory-beta")]);
    for (const scope of [a, b]) {
      const conversation = await createConversation(scope.req, scope.org, scope.agent);
      const result = await run(
        scope.req,
        scope.org,
        conversation,
        1,
        tool("write", { path: "project/scope", description: scope.name, body: scope.name }),
      );
      expect(result).toMatchObject({ isError: false });
      expect(await memories(scope.org)).toMatchObject([
        { path: "project/scope.md", embedding_model: null },
      ]);
      const mapped = await scope.req({
        method: "PUT",
        url: `/api/v1/orgs/${scope.org}/model-purposes/memory.embed`,
        payload: { target: { model: { provider: "model-fake", model: "fake-embed" } } },
      });
      expect(mapped.statusCode, mapped.body).toBe(200);
    }
    for (const [scope, sibling] of [
      [a, b],
      [b, a],
    ] as const) {
      const conversation = await createConversation(scope.req, scope.org, scope.agent);
      const found = await run(
        scope.req,
        scope.org,
        conversation,
        1,
        tool("search", { query: scope.name }),
      );
      expect(found?.content).toContain(scope.name);
      expect(found?.content).not.toContain(sibling.name);
      const context = requestsOf(conversation)[0]?.system.find((entry) =>
        entry.includes(CONTEXT_OPEN),
      );
      expect(context).toContain(scope.name);
      expect(context).not.toContain(sibling.name);
      await waitFor(
        async () => (await memories(scope.org))[0]?.embedding_model === "model-fake/fake-embed",
        20_000,
        `the ${scope.name} embedding queue`,
      );
    }
    const [own] = await memories(a.org);
    const [foreign] = await memories(b.org);
    if (!own || !foreign) throw new Error("Fixture memory missing");
    await sql`INSERT INTO plugin_memory.memory_links (memory_id, to_path, org_id)
      VALUES (${foreign.id}, ${own.path}, ${b.org})`.execute(raw);
    // The composite FK refuses a cross-org neighbor even in a privileged session.
    await expect(
      sql`INSERT INTO plugin_memory.memory_neighbors (memory_id, neighbor_id, score, org_id)
      VALUES (${own.id}, ${foreign.id}, 0.9, ${a.org})`.execute(raw),
    ).rejects.toMatchObject({
      code: "23503",
    });
    await sql`INSERT INTO plugin_memory.memory_neighbors (memory_id, neighbor_id, score, org_id)
      VALUES (${foreign.id}, ${foreign.id}, 0.9, ${b.org})`.execute(raw);
    const memoryDb = createDb(await testExtensionDbUrl(pgc.url, "memory"), 1);
    try {
      const inScope = <T>(org: string, run: (tx: typeof memoryDb) => Promise<T>) =>
        memoryDb.transaction().execute(async (tx) => {
          await sql`SELECT set_config('capybara.rls', 'enforce', true),
            set_config('capybara.scope', ${org ? "org" : ""}, true),
            set_config('capybara.org_id', ${org}, true)`.execute(tx);
          return run(tx);
        });
      const probe = async (tx: typeof memoryDb) =>
        (
          await sql`
        SELECT 'link' AS kind FROM plugin_memory.memory_links WHERE memory_id = ${foreign.id}
        UNION ALL
        SELECT 'neighbor' AS kind FROM plugin_memory.memory_neighbors WHERE neighbor_id = ${foreign.id}
      `.execute(tx)
        ).rows;
      expect(await inScope(a.org, probe)).toEqual([]);
      expect(await inScope(b.org, probe)).toEqual([{ kind: "link" }, { kind: "neighbor" }]);
      expect(await inScope("", probe)).toEqual([]);
      await expect(
        inScope(a.org, (tx) =>
          sql`
        INSERT INTO plugin_memory.memory_links (memory_id, to_path, org_id)
        VALUES (${foreign.id}, 'denied', ${b.org})
      `.execute(tx),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await memoryDb.destroy();
    }
    const graph = await a.req({
      method: "GET",
      url: `/api/v1/orgs/${a.org}/ui/views/memory/overview?locale=en`,
    });
    expect(graph.statusCode, graph.body).toBe(200);
    expect(graph.json()).toMatchObject({
      view: { data: { nodes: [{ id: own.id }], edges: [] } },
    });
    for (const actionId of ["open", "delete"]) {
      const response = await a.req({
        method: "POST",
        url: `/api/v1/orgs/${a.org}/ui/actions/memory/overview`,
        payload: { actionId, payload: { agentId: a.agent, memoryId: foreign.id }, locale: "en" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ toast: { en: "This memory no longer exists." } });
    }
    expect(await memories(b.org)).toMatchObject([{ id: foreign.id }]);

    const cleaned = async (scope: typeof a) => {
      await waitFor(
        async () =>
          (await memories(scope.org)).length === 0 && (await owners(scope.org)).length === 0,
        20_000,
        `the ${scope.name} cleanup hook`,
      );
    };
    const deletedOrg = await b.req({ method: "DELETE", url: `/api/v1/orgs/${b.org}` });
    expect(deletedOrg.statusCode, deletedOrg.body).toBe(204);
    await cleaned(b);
    const { rows: dangling } = await sql`
      select memory_id from plugin_memory.memory_links where memory_id = ${foreign.id}
      union all
      select memory_id from plugin_memory.memory_neighbors where neighbor_id = ${foreign.id}
    `.execute(raw);
    expect(dangling).toEqual([]);
    expect(await memories(a.org)).toMatchObject([
      { path: "project/scope.md", embedding_model: "model-fake/fake-embed" },
    ]);
    expect(await owners(a.org)).toHaveLength(1);
    const deletedAgent = await a.req({
      method: "DELETE",
      url: `/api/v1/orgs/${a.org}/agents/${a.agent}`,
    });
    expect(deletedAgent.statusCode, deletedAgent.body).toBeLessThan(300);
    await cleaned(a);
  }, 120_000);
});
