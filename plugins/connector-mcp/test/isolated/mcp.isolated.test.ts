import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConversation,
  createDb,
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  eventsOf,
  type FakeMcpServer,
  type FakeMcpTool,
  type FakeOAuthServer,
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
  startFakeMcpServer,
  startFakeOAuthServer,
} from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  importModelFake,
  modelFakeArchive,
  runTool,
  startTlsFront,
  type TlsFront,
  textOf,
} from "./isolated-kernel.js";

/**
 * connector-mcp on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2, the runtime
 * evidence for marking `connector@1` isolatable): the packed plugin runs isolated under the test
 * seam's `connectorFixture` admission (no full access), and every session operation the kernel
 * makes (list, call, resources, prompts) is answered by the sandboxed child. The child has no
 * network: its requests go through the kernel's `ctx.net`, which attaches the connection's
 * credential from a one-use reference the child gets from `auth()`; the plugin never holds a
 * token or key. The fake MCP servers sit behind an HTTPS front under public hostnames the net seam
 * maps to it; the fake OAuth server is the kernel's own (its token requests never cross the child).
 * The scripted model, imported and approved for full access by a super admin as any trusted model
 * provider is, makes the agent runs call the tools. Needs the dedicated Engine and guard state
 * directory of .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "connector-mcp";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
const PUBLIC = "https://cap.example";
const CALLBACK = `${PUBLIC}/api/v1/oauth/callback`;
/** The canaries: they reach the fake servers, never a log line, an event or a response. */
const TOKEN = "mcp-bearer-canary-5d1f0c2a9e7b4f36";
const API_KEY = "mcp-query-key-canary-8a3e6b0d2c914f57";
const CLIENT = { clientId: "mcp-isolated-client", clientSecret: "mcp-client-secret-4b9e2d7a1c" };
/** Public hostnames of the fakes (the front serves them all; the net seam maps them to it). */
const HOSTS = {
  docs: "docs.mcp.example",
  keyed: "keyed.mcp.example",
  work: "work.mcp.example",
  big: "big.mcp.example",
} as const;
/** More tools than one connector list page (224 KiB of the isolated codec) holds. */
const BIG_TOOLS = 400;

const engineSocket = process.env.CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET;
const stateDir = process.env.CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY;
const configured = engineSocket !== undefined && stateDir !== undefined;

describe.runIf(process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" && !configured)(
  "the isolated tier is required",
  () => {
    it("is configured", () => {
      throw new Error(
        "CAPYBARA_TEST_REQUIRE_ISOLATION=1 but CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET or _STATE_DIRECTORY is unset",
      );
    });
  },
);

/** The public URL of a fake's MCP endpoint under its hostname. */
const publicUrl = (host: string, server: FakeMcpServer) =>
  `https://${host}${new URL(server.url).pathname}`;

const whoami: FakeMcpTool = {
  name: "whoami",
  description: "Tell whether the request carried a credential.",
  annotations: { readOnlyHint: true },
  // the answer never echoes the credential: the child reads this result
  handler: ({ headers }) => ({
    content: [{ type: "text", text: headers.authorization ? "authorized" : "anonymous" }],
  }),
};

describe.skipIf(!configured)("connector-mcp on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let req: KernelRequest;
  let orgId: string;
  let agentId: string;
  let as: FakeOAuthServer;
  let front: TlsFront;
  const servers: Record<keyof typeof HOSTS, FakeMcpServer> = {} as never;
  const logLines: string[] = [];

  // Diagnostics: a failed test prints the kernel's warn and error lines written while it ran.
  let logMark = 0;
  beforeEach(({ onTestFailed }) => {
    logMark = logLines.length;
    onTestFailed(() => {
      const lines = logLines.slice(logMark).filter((l) => /"level":"(warn|error|fatal)"/.test(l));
      console.error(`kernel warn/error log lines during this test:\n${lines.join("\n")}`);
    });
  });
  const bodies: string[] = [];

  /** `req`, keeping every response body for the canary check. */
  const call: KernelRequest = async (opts) => {
    const res = await req(opts);
    bodies.push(res.body);
    return res;
  };

  const createConnector = async (payload: Record<string, unknown>): Promise<string> => {
    const res = await call({ method: "POST", url: `/api/v1/orgs/${orgId}/connectors`, payload });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { connector: { id: string } }).connector.id;
  };

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "connector-mcp-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    as = await startFakeOAuthServer({ clients: [{ ...CLIENT, redirectUris: [CALLBACK] }] });
    servers.docs = await startFakeMcpServer({
      requireBearer: TOKEN,
      tools: [whoami],
      prompts: [
        {
          name: "greet",
          description: "Greet someone.",
          arguments: [{ name: "who", required: true }],
        },
      ],
      resources: [
        { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown", text: "# Handbook" },
      ],
    });
    servers.keyed = await startFakeMcpServer({ tools: [whoami] });
    servers.work = await startFakeMcpServer({
      verifyBearer: (token) => as.verify(token),
      tools: [whoami],
    });
    servers.big = await startFakeMcpServer({
      tools: Array.from({ length: BIG_TOOLS }, (_, i) => ({
        name: `tool_${String(i).padStart(3, "0")}`,
        description: `Tool ${i}. ${"Describes the operation at length for the list size. ".repeat(16)}`,
        annotations: { readOnlyHint: true },
      })),
    });
    front = await startTlsFront(
      Object.fromEntries(
        (Object.keys(HOSTS) as (keyof typeof HOSTS)[]).map((name) => [
          HOSTS[name],
          { upstream: new URL(servers[name].url).origin },
        ]),
      ),
    );
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { connectorFixture: true } },
      net: { hosts: front.seamHosts(), ca: front.cert },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: {
        roles: ["api", "worker"],
        http: { port: 0, publicUrl: PUBLIC },
        auth: { cookieSecure: false },
        // the kernel's own OAuth requests reach the fake authorization server on loopback
        tools: { oauthAllowInsecureLoopback: true },
      },
    });
    raw = createDb(kernel.db.adminUrl, 3);
    db = kernelDb(raw);
    await createLocalAccount(db, "admin", "Admin", { superAdmin: true });
    req = await login(kernel, "admin");
    orgId = await createOrg(req, "Acme");
    await enableOrgExtension(req, orgId, PLUGIN);
    await importModelFake(req, req, orgId, await modelFakeArchive(MODEL_FAKE_DIR));
    const agent = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Helper",
          instructions: "Be helpful.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: [],
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    agentId = (agent.json() as { agent: { id: string } }).agent.id;
  });

  afterAll(async () => {
    await raw?.destroy();
    await kernel?.close();
    await front?.close();
    await Promise.all(Object.values(servers).map((s) => s.stop()));
    await as?.stop();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("runs isolated under a grant with no full-access realm", async () => {
    await expectIsolated(kernel, PLUGIN);
    const grant = await db
      .selectFrom("extension_revision_grants")
      .select(["realms"])
      .where("plugin", "=", PLUGIN)
      .where("state", "in", ["approved", "partially_revoked"])
      .executeTakeFirstOrThrow();
    expect(grant.realms).toEqual({});
  });

  it("calls a tool with an org bearer token the kernel attaches", async () => {
    await createConnector({
      name: "Docs",
      slug: "docs",
      connector: "mcp",
      endpoint: { url: publicUrl(HOSTS.docs, servers.docs) },
      auth: { type: "bearer", ownership: "org" },
      credential: { token: TOKEN },
    });
    const convId = await createConversation(req, orgId, agentId);
    const result = await runTool(req, db, orgId, convId, 1, "mcp__docs__whoami", {});
    expect(result).toMatchObject({ isError: false });
    expect(textOf(result.content)).toBe("authorized");
    // the server got the token (it refuses any other bearer), through the front
    expect(servers.docs.calls.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(front.requests.some((r) => r.host === HOSTS.docs)).toBe(true);
    await expectIsolated(kernel, PLUGIN);
  });

  it("calls a tool with an API key the kernel puts in the query", async () => {
    await createConnector({
      name: "Keyed",
      slug: "keyed",
      connector: "mcp",
      endpoint: { url: publicUrl(HOSTS.keyed, servers.keyed) },
      auth: { type: "api_key", ownership: "org", in: "query", name: "api_key" },
      credential: { token: API_KEY },
    });
    const convId = await createConversation(req, orgId, agentId);
    const result = await runTool(req, db, orgId, convId, 1, "mcp__keyed__whoami", {});
    expect(result).toMatchObject({ isError: false });
    const posts = servers.keyed.requests.filter((r) => r.httpMethod === "POST");
    expect(posts.length).toBeGreaterThan(0);
    for (const r of posts) {
      expect(new URL(r.url, "https://keyed.mcp.example").searchParams.get("api_key")).toBe(API_KEY);
    }
  });

  it("refreshes an OAuth token once on a 401 and retries with a new reference", async () => {
    const connectorId = await createConnector({
      name: "Work",
      slug: "work",
      connector: "mcp",
      endpoint: { url: publicUrl(HOSTS.work, servers.work) },
      auth: {
        type: "oauth_code",
        ownership: "personal",
        discovery: "manual",
        authorizationUrl: `${as.issuer}/authorize`,
        tokenUrl: `${as.issuer}/token`,
        client: "manual",
      },
      credential: CLIENT,
    });
    // the member connects in the browser: the fake authorization server approves at once
    const connect = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/connect`,
      payload: {},
    });
    expect(connect.statusCode, connect.body).toBe(200);
    const authorize = await fetch(
      (connect.json() as { authorizationUrl: string }).authorizationUrl,
      {
        redirect: "manual",
      },
    );
    expect(authorize.status).toBe(302);
    const back = new URL(authorize.headers.get("location") ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    const callback = await call({
      method: "GET",
      url: `${back.pathname}${back.search}`,
      csrf: false,
    });
    expect(callback.statusCode, callback.body).toBe(302);

    const convId = await createConversation(req, orgId, agentId);
    expect(
      textOf((await runTool(req, db, orgId, convId, 1, "mcp__work__whoami", {})).content),
    ).toBe("authorized");
    const firstBearer = servers.work.calls.at(-1)?.headers.authorization;
    expect(firstBearer).toMatch(/^Bearer /);

    // the access token dies at the authorization server: the next call gets a 401
    as.revokeAccessTokens();
    const refreshes = () => as.tokenRequests.filter((r) => r.grantType === "refresh_token");
    const refreshesBefore = refreshes().length;
    const rejectedBefore = servers.work.requests.length;
    const result = await runTool(req, db, orgId, convId, 2, "mcp__work__whoami", {});
    expect(result).toMatchObject({ isError: false });
    expect(textOf(result.content)).toBe("authorized");
    // one refresh, and the retried call carried the new token (a new reference: the old one was spent)
    expect(refreshes().slice(refreshesBefore)).toMatchObject([{ status: 200 }]);
    const retried = servers.work.calls.at(-1)?.headers.authorization ?? "";
    expect(retried).not.toBe(firstBearer);
    expect(as.verify(retried.replace(/^Bearer /, ""))).toBe(true);
    expect(servers.work.requests.length).toBeGreaterThan(rejectedBefore);
  });

  it("lists a tool catalog larger than one page of the isolated codec", async () => {
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Big",
        slug: "big",
        connector: "mcp",
        endpoint: { url: publicUrl(HOSTS.big, servers.big) },
        auth: { type: "none" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { id, tools } = (
      res.json() as { connector: { id: string; tools: { name: string; description: string }[] } }
    ).connector;
    // so many tools do not fit the scripted model's context: the later runs go without them
    const removed = await call({ method: "DELETE", url: `/api/v1/orgs/${orgId}/connectors/${id}` });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    expect(tools).toHaveLength(BIG_TOOLS);
    expect(tools.at(-1)?.name).toBe(`tool_${BIG_TOOLS - 1}`);
    // the descriptions alone are past one 224 KiB page: the list crossed in pages
    const bytes = Buffer.byteLength(JSON.stringify(tools.map((t) => t.description)), "utf8");
    expect(bytes).toBeGreaterThan(256 * 1024);
  });

  it("serves resources and prompts from the sandboxed child", async () => {
    const list = await call({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/connectors`,
    });
    expect(list.statusCode, list.body).toBe(200);
    const docs = (list.json() as { connectors: { id: string; slug: string }[] }).connectors.find(
      (c) => c.slug === "docs",
    );
    expect(docs).toBeDefined();
    const connectorId = docs?.id as string;

    const resources = await call({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/connectors/resources?connectorId=${connectorId}`,
    });
    expect(resources.statusCode, resources.body).toBe(200);
    expect((resources.json() as { resources: { uri: string }[] }).resources).toEqual([
      expect.objectContaining({ uri: "docs://handbook", name: "Handbook" }),
    ]);

    const prompts = await call({ method: "GET", url: `/api/v1/orgs/${orgId}/connectors/prompts` });
    expect(prompts.statusCode, prompts.body).toBe(200);
    expect((prompts.json() as { prompts: { name: string }[] }).prompts).toContainEqual(
      expect.objectContaining({ connectorId, name: "greet" }),
    );
    const rendered = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/prompts/greet`,
      payload: { arguments: { who: "Ada" } },
    });
    expect(rendered.statusCode, rendered.body).toBe(200);
    expect((rendered.json() as { text: string }).text).toBe('prompt greet {"who":"Ada"}');

    const convId = await createConversation(req, orgId, agentId);
    const read = await runTool(req, db, orgId, convId, 1, "mcp__docs__read_resource", {
      uri: "docs://handbook",
    });
    expect(read).toMatchObject({ isError: false });
    expect(textOf(read.content)).toBe("# Handbook");
  });

  it("never lets a credential into a log line, an event or a response", async () => {
    const canaries = [TOKEN, API_KEY, CLIENT.clientSecret, ...as.issuedSecrets()];
    const conversations = await db.selectFrom("conversations").select("id").execute();
    const events = (await Promise.all(conversations.map((c) => eventsOf(db, c.id)))).flat();
    const seen = [logLines.join("\n"), bodies.join("\n"), JSON.stringify(events)].join("\n");
    for (const canary of canaries) {
      expect(seen).not.toContain(canary);
      expect(seen).not.toContain(Buffer.from(canary).toString("base64"));
    }
    // the kernel kept serving the plugin isolated through every call
    await expectIsolated(kernel, PLUGIN);
  });
});
