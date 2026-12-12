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
  type FakeOAuthServer,
  type FakeOpenApiServer,
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
  startFakeOAuthServer,
  startFakeOpenApiServer,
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
 * connector-openapi on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2, the
 * runtime evidence for marking `connector@1` isolatable): the packed plugin runs isolated under the
 * test seam's `connectorFixture` admission (no full access). The sandboxed child fetches the
 * OpenAPI document (without credentials), lists one tool per operation and calls them, every
 * request through the kernel's `ctx.net`; `baseUrl` is the credential origin, and the kernel
 * attaches the API key (header or query) or the OAuth token from the one-use reference the child
 * gets from `auth()`. The fake APIs sit behind an HTTPS front under public hostnames the net seam
 * maps to it; the fake OAuth server is the kernel's own. The scripted model, imported and approved
 * for full access by a super admin as any trusted model provider is, makes the agent runs call the
 * tools. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "connector-openapi";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
const PUBLIC = "https://cap.example";
const CALLBACK = `${PUBLIC}/api/v1/oauth/callback`;
/** The canaries: they reach the fake APIs, never a log line, an event or a response. */
const HEADER_KEY = "openapi-header-key-canary-2e7c9a1f5b30";
const QUERY_KEY = "openapi-query-key-canary-6f0d3b8e4a12";
const CLIENT = { clientId: "openapi-isolated-client", clientSecret: "openapi-secret-9c2a5e1b7d" };
/** Public hostnames of the fakes (the front serves them all; the net seam maps them to it). */
const HOSTS = {
  header: "pets.openapi.example",
  query: "query.openapi.example",
  oauth: "oauth.openapi.example",
  big: "big.openapi.example",
} as const;
/** More operations than one connector list page (224 KiB of the isolated codec) holds. */
const BIG_OPERATIONS = 400;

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

/** An OpenAPI 3.0 document with `n` read-only operations, each with a long description. */
function bigSpec(n: number): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) {
    const id = `op_${String(i).padStart(3, "0")}`;
    paths[`/${id}`] = {
      get: {
        operationId: id,
        summary: `Operation ${i}`,
        description: `Operation ${i}. ${"Describes the operation at length for the list size. ".repeat(16)}`,
        responses: { "200": { description: "OK" } },
      },
    };
  }
  return {
    openapi: "3.0.3",
    info: { title: "Big", version: "1.0.0" },
    servers: [{ url: `https://${HOSTS.big}/v1` }],
    paths,
  };
}

/** The endpoint of a fake behind the front: its document, and its API as the credential origin. */
const endpointOf = (host: string) => ({
  specUrl: `https://${host}/openapi.json`,
  baseUrl: `https://${host}/v1`,
});

describe.skipIf(!configured)("connector-openapi on the isolated tier", () => {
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
  const apis: Record<keyof typeof HOSTS, FakeOpenApiServer> = {} as never;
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

  const createConnector = async (payload: Record<string, unknown>) => {
    const res = await call({ method: "POST", url: `/api/v1/orgs/${orgId}/connectors`, payload });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { connector: { id: string; tools: { name: string }[] } }).connector;
  };

  /** The fake's API requests (not its document). */
  const apiRequests = (name: keyof typeof HOSTS) =>
    apis[name].requests.filter((r) => r.path.startsWith("/v1/"));

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "connector-openapi-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    as = await startFakeOAuthServer({ clients: [{ ...CLIENT, redirectUris: [CALLBACK] }] });
    apis.header = await startFakeOpenApiServer({ apiKey: HEADER_KEY, apiKeyIn: "header" });
    apis.query = await startFakeOpenApiServer({ apiKey: QUERY_KEY, apiKeyIn: "query" });
    // the front checks the OAuth bearer for this one (the fake API itself takes no key)
    apis.oauth = await startFakeOpenApiServer();
    apis.big = await startFakeOpenApiServer({ spec: () => bigSpec(BIG_OPERATIONS) });
    front = await startTlsFront({
      [HOSTS.header]: { upstream: apis.header.url },
      [HOSTS.query]: { upstream: apis.query.url },
      [HOSTS.oauth]: {
        upstream: apis.oauth.url,
        // the document is public; the API takes only a live token of the authorization server
        authorize: (headers, path) => {
          if (!path.startsWith("/v1/")) return true;
          const bearer = /^Bearer (.+)$/.exec(String(headers.authorization ?? ""))?.[1];
          return bearer !== undefined && as.verify(bearer);
        },
      },
      [HOSTS.big]: { upstream: apis.big.url },
    });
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
        tools: {
          // the kernel's own OAuth requests reach the fake authorization server on loopback
          oauthAllowInsecureLoopback: true,
          // each pet store connection adds every operation of the document to the agent; the runs
          // call them directly, so they stay loaded up front instead of behind ToolSearch
          searchThresholdTools: 1000,
          searchThresholdTokens: 1_000_000,
        },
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
    await Promise.all(Object.values(apis).map((a) => a.stop()));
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

  it("calls an operation with an API key header the kernel attaches", async () => {
    await createConnector({
      name: "Pets",
      slug: "pets",
      connector: "openapi",
      endpoint: endpointOf(HOSTS.header),
      auth: { type: "api_key", ownership: "org", in: "header", name: "X-API-Key" },
      credential: { token: HEADER_KEY },
    });
    // the document was fetched by the child through ctx.net, without the key
    const doc = apis.header.requests.find((r) => r.path === "/openapi.json");
    expect(doc).toBeDefined();
    expect(doc?.headers["x-api-key"]).toBeUndefined();

    const convId = await createConversation(req, orgId, agentId);
    const result = await runTool(req, db, orgId, convId, 1, "mcp__pets__listPets", {
      query: { limit: 5 },
    });
    expect(result, textOf(result.content)).toMatchObject({ isError: false });
    expect(textOf(result.content)).toContain("HTTP 200");
    expect(apiRequests("header").at(-1)?.headers["x-api-key"]).toBe(HEADER_KEY);
    await expectIsolated(kernel, PLUGIN);
  });

  it("calls an operation with an API key the kernel puts in the query", async () => {
    await createConnector({
      name: "Query pets",
      slug: "qpets",
      connector: "openapi",
      endpoint: endpointOf(HOSTS.query),
      auth: { type: "api_key", ownership: "org", in: "query", name: "api_key" },
      credential: { token: QUERY_KEY },
    });
    const convId = await createConversation(req, orgId, agentId);
    const result = await runTool(req, db, orgId, convId, 1, "mcp__qpets__listPets", {
      query: { limit: 1 },
    });
    expect(result, textOf(result.content)).toMatchObject({ isError: false });
    expect(textOf(result.content)).toContain("HTTP 200");
    const sent = new URLSearchParams(apiRequests("query").at(-1)?.query ?? "");
    expect(sent.get("api_key")).toBe(QUERY_KEY);
    expect(sent.get("limit")).toBe("1");
  });

  it("refreshes an OAuth token once on a 401 and retries with a new reference", async () => {
    const { id: connectorId } = await createConnector({
      name: "OAuth pets",
      slug: "opets",
      connector: "openapi",
      endpoint: endpointOf(HOSTS.oauth),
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

    const atFront = () =>
      front.requests.filter((r) => r.host === HOSTS.oauth && r.path.startsWith("/v1/"));
    const convId = await createConversation(req, orgId, agentId);
    const first = await runTool(req, db, orgId, convId, 1, "mcp__opets__listPets", {});
    expect(first, textOf(first.content)).toMatchObject({ isError: false });
    const firstBearer = String(atFront().at(-1)?.headers.authorization ?? "");
    expect(firstBearer).toMatch(/^Bearer /);

    // the access token dies at the authorization server: the next call gets a 401 at the front
    as.revokeAccessTokens();
    const refreshes = () => as.tokenRequests.filter((r) => r.grantType === "refresh_token");
    const refreshesBefore = refreshes().length;
    const sentBefore = atFront().length;
    const result = await runTool(req, db, orgId, convId, 2, "mcp__opets__listPets", {});
    expect(result, textOf(result.content)).toMatchObject({ isError: false });
    expect(textOf(result.content)).toContain("HTTP 200");
    // one refused request with the old token, one refresh, one retry with the new token
    const sent = atFront().slice(sentBefore);
    expect(sent.map((r) => r.headers.authorization)).toEqual([firstBearer, expect.any(String)]);
    const retried = String(sent[1]?.headers.authorization ?? "");
    expect(retried).not.toBe(firstBearer);
    expect(as.verify(retried.replace(/^Bearer /, ""))).toBe(true);
    expect(refreshes().slice(refreshesBefore)).toMatchObject([{ status: 200 }]);
  });

  it("lists more operations than one page of the isolated codec holds", async () => {
    const { id, tools } = await createConnector({
      name: "Big",
      slug: "big",
      connector: "openapi",
      endpoint: endpointOf(HOSTS.big),
      auth: { type: "none" },
    });
    // so many tools do not fit the scripted model's context: the later runs go without them
    const removed = await call({ method: "DELETE", url: `/api/v1/orgs/${orgId}/connectors/${id}` });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    expect(tools).toHaveLength(BIG_OPERATIONS);
    expect(tools.map((t) => t.name)).toContain(`op_${BIG_OPERATIONS - 1}`);
    // the tool definitions alone are past one 224 KiB page: the list crossed in pages
    expect(Buffer.byteLength(JSON.stringify(tools), "utf8")).toBeGreaterThan(256 * 1024);
  });

  it("never lets a credential into a log line, an event or a response", async () => {
    const canaries = [HEADER_KEY, QUERY_KEY, CLIENT.clientSecret, ...as.issuedSecrets()];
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
