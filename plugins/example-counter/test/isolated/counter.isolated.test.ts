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
  joinOrg,
  type KernelRequest,
  kernelDb,
  login,
  waitFor,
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
 * example-counter on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2): the packed
 * plugin runs isolated without full access (`counter@1` is isolatable since catalog 11; its member
 * routes run through the kernel's `http.route` path under the test seam's `httpRoutesFixture`
 * admission until HTTP is marked). Its migrations run under its own login into its own schema, with
 * row-level security on its org-scoped tables. Isolated data is per org: a signed-in member's routes
 * and the delayed job (`ctx.queue`, which carries its org) are answered by the sandboxed child in
 * that org's lane, two orgs keep separate counts, a signed-out call is refused, and the kernel reads
 * each org's own `counter@1` report for the admin overview. Needs the dedicated Engine and guard
 * state directory of .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "example-counter";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const BASE = `/plugins/${PLUGIN}`;
/** The deployment step: every increment adds it. */
const STEP = 3;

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

describe.skipIf(!configured)("example-counter on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  let admin: KernelRequest;
  /** Org A, where `member` is a plain member, and org B, where only the admin is (as its owner). */
  let orgA: string;
  let orgB: string;
  /** Personal API tokens: member routes accept only these, never a session cookie. */
  let memberToken: string;
  let adminToken: string;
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

  /** A member route of the plugin in `orgId`, sent with `token` (none: signed out). */
  const send = (orgId: string, method: "GET" | "POST", path: string, token?: string) =>
    kernel.http.inject({
      method,
      url: `${BASE}/orgs/${orgId}${path}`,
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });
  const route = async (orgId: string, token: string, method: "GET" | "POST", path: string) => {
    const res = await send(orgId, method, path, token);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Record<string, unknown>;
  };
  const count = async (orgId: string, token: string) =>
    (await route(orgId, token, "GET", "/count")).count as number;

  /** A signed-in user's personal API token. */
  const personalToken = async (req: KernelRequest) => {
    const res = await req({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "counter" },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return (res.json() as { token: string }).token;
  };

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "example-counter-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { httpRoutesFixture: true } },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: {
        // the delayed increment is a queue job: a worker runs it
        roles: ["api", "worker"],
        extensionConfig: { [PLUGIN]: { step: STEP } },
      },
    });
    raw = createDb(kernel.db.adminUrl, 2);
    await createLocalAccount(kernelDb(raw), "admin", "Admin", { superAdmin: true });
    admin = await login(kernel, "admin");
    orgA = await createOrg(admin, "Acme");
    orgB = await createOrg(admin, "Globex");
    await enableOrgExtension(admin, orgA, PLUGIN);
    await enableOrgExtension(admin, orgB, PLUGIN);
    const member = await joinOrg(kernel, admin, orgA, "member", "member");
    memberToken = await personalToken(member.req);
    adminToken = await personalToken(admin);
  });

  afterAll(async () => {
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
    const schema = "plugin_example_counter";
    const { rows: owner } = await sql<{ owner: string }>`
      SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${schema}`.execute(
      raw,
    );
    expect(owner).toEqual([{ owner: own }]);
    const { rows: tables } = await sql<{ tablename: string; tableowner: string }>`
      SELECT tablename, tableowner FROM pg_tables WHERE schemaname = ${schema}
      ORDER BY tablename`.execute(raw);
    // the plugin's tables and its migration ledger (the kernel's effect handoff table is the
    // provisioner's)
    const owners = Object.fromEntries(tables.map((t) => [t.tablename, t.tableowner]));
    expect(owners).toMatchObject({ _migrations: own, counters: own, events: own });
    // both counter tables are org-scoped: row-level security enabled and forced
    const { rows: rls } = await sql<{ table: string; enabled: boolean; forced: boolean }>`
      SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname IN ('counters', 'events')
      ORDER BY c.relname`.execute(raw);
    expect(rls).toEqual([
      { table: "counters", enabled: true, forced: true },
      { table: "events", enabled: true, forced: true },
    ]);
  });

  it("serves a signed-in member's routes and runs the org's delayed job from the sandboxed child", async () => {
    const start = await count(orgA, memberToken);
    expect(await route(orgA, memberToken, "POST", "/inc")).toEqual({ count: start + STEP });
    expect(await route(orgA, memberToken, "POST", "/inc")).toEqual({ count: start + 2 * STEP });
    expect(await count(orgA, memberToken)).toBe(start + 2 * STEP);

    // the queued increment runs on the worker, in the child, in org A's lane, once
    const { jobId } = (await route(orgA, memberToken, "POST", "/inc-later")) as { jobId: string };
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(
      async () => (await count(orgA, memberToken)) === start + 3 * STEP,
      60_000,
      "the delayed increment",
    );
    const { rows } = await sql<{ n: string; org_id: string }>`
      SELECT count(*)::text AS n, min(org_id) AS org_id
      FROM plugin_example_counter.events WHERE job_id = ${jobId}`.execute(raw);
    expect(rows).toEqual([{ n: "1", org_id: orgA }]);
    await expectIsolated(kernel, PLUGIN);
  });

  it("keeps a separate count per org", async () => {
    const a = await count(orgA, adminToken);
    const b = await count(orgB, adminToken);
    expect(await route(orgB, adminToken, "POST", "/inc")).toEqual({ count: b + STEP });
    expect(await count(orgB, adminToken)).toBe(b + STEP);
    expect(await count(orgA, adminToken)).toBe(a);
    expect(await route(orgA, adminToken, "POST", "/inc")).toEqual({ count: a + STEP });
    expect(await count(orgB, adminToken)).toBe(b + STEP);
    // the rows carry their org
    const { rows } = await sql<{ org_id: string; n: string }>`
      SELECT org_id, n::text FROM plugin_example_counter.counters`.execute(raw);
    expect(Object.fromEntries(rows.map((r) => [r.org_id, r.n]))).toEqual({
      [orgA]: String(a + STEP),
      [orgB]: String(b + STEP),
    });
    expect(rows).toHaveLength(2);
  });

  it("refuses a signed-out call and a member of another org", async () => {
    const before = await count(orgB, adminToken);
    for (const [method, path] of [
      ["GET", "/count"],
      ["POST", "/inc"],
      ["POST", "/inc-later"],
    ] as const) {
      expect((await send(orgB, method, path)).statusCode, `${method} ${path}`).toBe(401);
      expect((await send(orgB, method, path, memberToken)).statusCode, `${method} ${path}`).toBe(
        404,
      );
    }
    expect(await count(orgB, adminToken)).toBe(before);
  });

  it("reports each org's own count through counter@1 as the admin overview reads it", async () => {
    for (const orgId of [orgA, orgB]) {
      const current = await count(orgId, adminToken);
      const res = await admin({
        method: "GET",
        url: `/api/v1/admin/overview/usage-counters?orgId=${orgId}&tz=UTC`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const { sources } = res.json() as {
        sources: {
          extension: string;
          status: string;
          observations: { metric: string; unit: string; count: number }[];
        }[];
      };
      expect(sources).toEqual([
        expect.objectContaining({
          extension: PLUGIN,
          status: "ready",
          observations: [
            expect.objectContaining({ metric: "count", unit: "count", count: current }),
          ],
        }),
      ]);
    }
    // the two orgs' counts differ, so each report is the org's own
    expect(await count(orgA, adminToken)).not.toBe(await count(orgB, adminToken));
  });
});
