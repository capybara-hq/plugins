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
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
} from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeJina, startFakeJina } from "../fake-jina.js";
import {
  importModelFake,
  modelFakeArchive,
  runTool,
  startTlsFront,
  type TlsFront,
  textOf,
} from "./isolated-kernel.js";

/**
 * jina's web search on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2; the
 * `web-search@1` evidence): the packed plugin runs isolated without full access, and the kernel's
 * builtin WebSearch tool is answered by the sandboxed child. The platform's API key stays in the
 * kernel: the child's config holds only its presence, the child claims the reviewed placement
 * (`credentialPlacements` `search`, `web-search.search`) and the kernel attaches the key as a
 * Bearer token to the GET it allows under the platform-only search URL. The fake Jina sits behind
 * an HTTPS front for `s.jina.ai` (the default search URL), which the net seam maps to it.
 *
 * jina also provides `web-fetch@1`, which the catalog does not mark isolatable yet: the test seam's
 * `webFetchFixture` admits it. Its reader works the same way (core 3.3a prerequisites): the child
 * claims the `reader` placement (`web-fetch.fetch`) and the kernel attaches the key to the POST it
 * allows under the reader URL, `r.jina.ai` behind the same front. The scripted model, imported and approved
 * for full access by a super admin as any trusted model provider is, makes the agent run call
 * WebSearch. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "jina";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
/** The platform's key: it reaches the fake Jina, never the child, a log line, an event or a response. */
const API_KEY = "jina-platform-key-canary-3c8e1a6f0b947d25";
const SEARCH_HOST = "s.jina.ai";
const READER_HOST = "r.jina.ai";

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

describe.skipIf(!configured)("jina web search and fetch on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let fake: FakeJina;
  let front: TlsFront;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let req: KernelRequest;
  let orgId: string;
  const logLines: string[] = [];
  const bodies: string[] = [];

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "jina-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    fake = await startFakeJina();
    fake.respond((request) =>
      request.method === "POST"
        ? {
            status: 200,
            body: JSON.stringify({
              data: {
                url: "https://example.org/capybara",
                title: "Capybara",
                content: "Capybaras are the largest living rodents.",
              },
            }),
          }
        : {
            status: 200,
            body: JSON.stringify({
              data: [
                {
                  title: "Capybara facts",
                  url: "https://example.org/capybara",
                  description: "The largest rodent.",
                },
              ],
            }),
          },
    );
    front = await startTlsFront({
      [SEARCH_HOST]: { upstream: fake.url },
      [READER_HOST]: { upstream: fake.url },
    });
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      // web-fetch@1 is not marked isolatable yet; web-search@1 is (catalog 10)
      admission: { [PLUGIN]: { webFetchFixture: true } },
      net: { hosts: front.seamHosts(), ca: front.cert },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: {
        roles: ["api", "worker"],
        // the platform's key; the search URL stays its default, https://s.jina.ai
        extensionConfig: { [PLUGIN]: { apiKey: API_KEY } },
      },
    });
    raw = createDb(kernel.db.adminUrl, 3);
    db = kernelDb(raw);
    await createLocalAccount(db, "admin", "Admin", { superAdmin: true });
    const signedIn = await login(kernel, "admin");
    req = async (opts) => {
      const res = await signedIn(opts);
      bodies.push(res.body);
      return res;
    };
    orgId = await createOrg(req, "Acme");
    await enableOrgExtension(req, orgId, PLUGIN);
    await importModelFake(req, req, orgId, await modelFakeArchive(MODEL_FAKE_DIR));
  });

  afterAll(async () => {
    await raw?.destroy();
    await kernel?.close();
    await front?.close();
    await fake?.stop();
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

  it("searches from the sandboxed child with the key the kernel places", async () => {
    const agent = await req({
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
    const convId = await createConversation(
      req,
      orgId,
      (agent.json() as { agent: { id: string } }).agent.id,
    );
    const result = await runTool(req, db, orgId, convId, 1, "WebSearch", { query: "capybara" });
    expect(result).toMatchObject({ isError: false });
    const text = textOf(result.content);
    expect(text).toContain("Capybara facts");
    expect(text).toContain("https://example.org/capybara");

    // one GET under the search URL, through the front, with the key as a Bearer token
    const searches = fake.requests.filter((r) => r.method === "GET");
    expect(searches).toHaveLength(1);
    expect(searches[0]?.path).toBe("/?q=capybara");
    expect(searches[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(front.requests.map((r) => r.host)).toEqual([SEARCH_HOST]);
    await expectIsolated(kernel, PLUGIN);
  });

  it("reads a page from the sandboxed child with the key the kernel places", async () => {
    const agent = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Reader",
          instructions: "Be helpful.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: [],
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    const convId = await createConversation(
      req,
      orgId,
      (agent.json() as { agent: { id: string } }).agent.id,
    );
    const before = fake.requests.length;
    const result = await runTool(req, db, orgId, convId, 1, "WebFetch", {
      url: "https://example.org/capybara",
      prompt: "What are capybaras?",
    });
    expect(result, JSON.stringify(result)).toMatchObject({ isError: false });

    // one POST under the reader URL, the page URL in its body, the key as a Bearer token
    const reads = fake.requests.slice(before).filter((r) => r.method === "POST");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe("/");
    expect(JSON.parse(reads[0]?.body ?? "{}")).toEqual({ url: "https://example.org/capybara" });
    expect(reads[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(front.requests.at(-1)?.host).toBe(READER_HOST);
    await expectIsolated(kernel, PLUGIN);
  });

  it("never lets the key into a log line, an event or a response", async () => {
    const conversations = await db.selectFrom("conversations").select("id").execute();
    const events = (await Promise.all(conversations.map((c) => eventsOf(db, c.id)))).flat();
    const seen = [logLines.join("\n"), bodies.join("\n"), JSON.stringify(events)].join("\n");
    expect(seen).not.toContain(API_KEY);
    expect(seen).not.toContain(Buffer.from(API_KEY).toString("base64"));
  });
});
