import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  type KernelRequest,
  kernelDb,
  login,
  openSse,
  type SseClient,
} from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * example-board on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2): the packed
 * plugin runs isolated without full access, its embed UI entries admitted under the test seam's
 * `embedsFixture` and its routes run through the kernel's `http.route` path under
 * `httpRoutesFixture` (both until the catalog marks embeds and HTTP isolatable). The kernel lists
 * the embeds and mints their tickets from the manifest; it resolves a ticket before an embed route
 * reaches the sandboxed child, which gets only the verified caller and answers in that org's lane,
 * writing and reading its table under its own login. The public page and script carry no data and
 * run without an org. The SSE route streams the board's card changes. Needs the dedicated Engine
 * and guard state directory of .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "example-board";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const BASE = `/plugins/${PLUGIN}`;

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

type Card = { id: string; title: string; status: string; conversationId: string | null };

describe.skipIf(!configured)("example-board on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  let admin: KernelRequest;
  let orgA: string;
  let orgB: string;
  const streams: SseClient[] = [];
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

  /** A route of the plugin, with an embed ticket as Bearer token (none: no ticket). */
  const send = (method: "GET" | "POST", path: string, token?: string, payload?: unknown) =>
    kernel.http.inject({
      method,
      url: `${BASE}${path}`,
      headers: {
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(payload !== undefined && { "content-type": "application/json" }),
      },
      ...(payload !== undefined && { payload: JSON.stringify(payload) }),
    });

  /** The org page board's embed ticket in `orgId`, minted by the kernel for the signed-in admin. */
  const ticket = async (orgId: string) => {
    const res = await admin({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/embeds/${PLUGIN}/board/token`,
      payload: {},
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { token: string; src: string; expiresAt: string; expiresIn: number };
  };

  const cards = async (token: string) => {
    const res = await send("GET", "/ui/cards", token);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { cards: Card[] }).cards;
  };

  const create = async (token: string, title: string) => {
    const res = await send("POST", "/ui/cards", token, { title });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { card: Card }).card;
  };

  const sse = async (token?: string) => {
    const s = await openSse(
      `http://127.0.0.1:${kernel.port}${BASE}/ui/events`,
      token === undefined ? {} : { authorization: `Bearer ${token}` },
    );
    streams.push(s);
    return s;
  };

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "example-board-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { embedsFixture: true, httpRoutesFixture: true } },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: { roles: ["api", "worker"] },
    });
    raw = createDb(kernel.db.adminUrl, 2);
    await createLocalAccount(kernelDb(raw), "admin", "Admin", { superAdmin: true });
    admin = await login(kernel, "admin");
    orgA = await createOrg(admin, "Acme");
    orgB = await createOrg(admin, "Globex");
    await enableOrgExtension(admin, orgA, PLUGIN);
    await enableOrgExtension(admin, orgB, PLUGIN);
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    await raw?.destroy();
    await kernel?.close();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("runs isolated under a grant with no full-access realm", async () => {
    await expectIsolated(kernel, PLUGIN);
    const grant = await kernelDb(raw)
      .selectFrom("extension_revision_grants")
      .select(["realms"])
      .where("plugin", "=", PLUGIN)
      .where("state", "in", ["approved", "partially_revoked"])
      .executeTakeFirstOrThrow();
    expect(grant.realms).toEqual({});
  });

  it("applies its migrations under its own login, into its own schema", async () => {
    const database = new URL(kernel.db.adminUrl).pathname.slice(1);
    // the kernel's name for the plugin's dedicated login (`cap_ext_` + sha256(database \0 name))
    const own = `cap_ext_${createHash("sha256").update(database).update("\0").update(PLUGIN).digest("hex").slice(0, 40)}`;
    const schema = "plugin_example_board";
    const { rows: owner } = await sql<{ owner: string }>`
      SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${schema}`.execute(
      raw,
    );
    expect(owner).toEqual([{ owner: own }]);
    const { rows: tables } = await sql<{ tablename: string; tableowner: string }>`
      SELECT tablename, tableowner FROM pg_tables WHERE schemaname = ${schema}
      ORDER BY tablename`.execute(raw);
    const owners = Object.fromEntries(tables.map((t) => [t.tablename, t.tableowner]));
    expect(owners).toMatchObject({ _migrations: own, cards: own });
    // the org policy ships dark (0002_org_scope.sql), as in process
    const { rows: policies } = await sql<{ policyname: string }>`
      SELECT policyname FROM pg_policies
      WHERE schemaname = ${schema} AND tablename = 'cards'`.execute(raw);
    expect(policies).toEqual([{ policyname: "org_scope" }]);
  });

  it("lists both embeds and mints an org page ticket from the manifest", async () => {
    const res = await admin({ method: "GET", url: `/api/v1/orgs/${orgA}/ui/contributions` });
    expect(res.statusCode, res.body).toBe(200);
    const items = (res.json() as { items: Record<string, unknown>[] }).items.filter(
      (i) => i.plugin === PLUGIN,
    );
    expect(items.map((i) => [i.id, i.slot, i.kind, i.icon])).toEqual([
      ["board", "org.page", "embed", "layout-grid"],
      ["board-conv", "conversation.panel", "embed", "layout-grid"],
    ]);
    const issued = await ticket(orgA);
    expect(issued.src).toBe(`/plugin-ui/${PLUGIN}/board`);
    expect(issued.token.length).toBeGreaterThan(0);
    expect(issued.expiresIn).toBeGreaterThan(0);
  });

  it("serves the public page and script from the sandboxed child, without an org", async () => {
    for (const path of ["/ui/board", "/ui/board-conv"]) {
      const res = await send("GET", path);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.body).toContain("<title>Board</title>");
    }
    const js = await send("GET", "/ui/board.js");
    expect(js.statusCode, js.body).toBe(200);
    expect(js.headers["content-type"]).toMatch(/^text\/javascript/);
    expect(js.body.length).toBeGreaterThan(0);
    await expectIsolated(kernel, PLUGIN);
  });

  it("refuses every embed route without a valid ticket before the child runs", async () => {
    const before = await cards((await ticket(orgA)).token);
    for (const [method, path] of [
      ["GET", "/ui/cards"],
      ["POST", "/ui/cards"],
      ["POST", "/ui/cards/00000000-0000-4000-8000-000000000000"],
      ["GET", "/ui/events"],
    ] as const) {
      for (const token of [undefined, "not.a-ticket"]) {
        const res = await send(method, path, token, method === "POST" ? { title: "x" } : undefined);
        expect(res.statusCode, `${method} ${path}`).toBe(401);
        expect((res.json() as { error: { code: string } }).error.code).toBe("auth.required");
      }
    }
    // the refused writes wrote nothing
    expect(await cards((await ticket(orgA)).token)).toEqual(before);
  });

  it("writes and reads the org's cards in its lane; another org's ticket sees none of them", async () => {
    const { token } = await ticket(orgA);
    const card = await create(token, "Write spec");
    expect(card).toMatchObject({ title: "Write spec", status: "todo", conversationId: null });
    const moved = await send("POST", `/ui/cards/${card.id}`, token, { status: "doing" });
    expect(moved.statusCode, moved.body).toBe(200);
    expect((moved.json() as { card: Card }).card).toMatchObject({ id: card.id, status: "doing" });
    const bad = await send("POST", `/ui/cards/${card.id}`, token, { status: "bad" });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(await cards(token)).toContainEqual(
      expect.objectContaining({ id: card.id, title: "Write spec", status: "doing" }),
    );
    // the ticket's `?token=` form, where an iframe cannot set a header
    const query = await send("GET", `/ui/cards?token=${encodeURIComponent(token)}`);
    expect(query.statusCode, query.body).toBe(200);
    expect((query.json() as { cards: Card[] }).cards.map((c) => c.id)).toContain(card.id);

    // org B's ticket: its lane sees none of org A's cards and cannot move them
    const { token: tokenB } = await ticket(orgB);
    expect((await cards(tokenB)).map((c) => c.id)).not.toContain(card.id);
    const foreign = await send("POST", `/ui/cards/${card.id}`, tokenB, { status: "done" });
    expect(foreign.statusCode, foreign.body).toBe(404);
    const cardB = await create(tokenB, "Globex card");
    expect((await cards(token)).map((c) => c.id)).not.toContain(cardB.id);

    // the rows carry the org the kernel resolved from each ticket
    const { rows } = await sql<{ id: string; org_id: string; status: string }>`
      SELECT id::text, org_id, status FROM plugin_example_board.cards
      WHERE id IN (${card.id}, ${cardB.id}) ORDER BY title DESC`.execute(raw);
    expect(rows).toEqual([
      { id: card.id, org_id: orgA, status: "doing" },
      { id: cardB.id, org_id: orgB, status: "todo" },
    ]);
    await expectIsolated(kernel, PLUGIN);
  });

  it("streams the org's card changes over the SSE route", async () => {
    expect((await sse()).status).toBe(401);
    expect((await sse("not.a-ticket")).status).toBe(401);
    const { token } = await ticket(orgA);
    const card = await create(token, "Stream me");
    const stream = await sse(token);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toMatch(/^text\/event-stream/);
    await stream.until((m) => m.some((x) => x.event === "ready"), 60_000, "ready frame");
    const moved = await send("POST", `/ui/cards/${card.id}`, token, { status: "done" });
    expect(moved.statusCode, moved.body).toBe(200);
    await stream.until(
      (m) => m.some((x) => x.event === "cards" && (x.data ?? "").includes(card.id)),
      60_000,
      "cards frame",
    );
    const frames = stream.messages
      .filter((x) => x.event === "cards")
      .map((f) => JSON.parse(f.data ?? "{}") as unknown);
    expect(frames).toEqual([{ cardId: card.id, status: "done" }]);
    stream.close();
  });
});
