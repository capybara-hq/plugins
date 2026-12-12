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
 * plugin runs isolated without full access (`counter@1` is isolatable since catalog 11; its public
 * routes run through the kernel's `http.route` path under the test seam's `httpRoutesFixture`
 * admission until HTTP is marked). Its migrations run under its own login into its own schema; the
 * public routes and the delayed job (`ctx.queue`) are answered by the sandboxed child, and the
 * kernel reads its `counter@1` report for the admin overview. Needs the dedicated Engine and guard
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
  let orgId: string;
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

  /** A public route of the plugin, without a session (anyone may call them). */
  const route = async (method: "GET" | "POST", path: string) => {
    const res = await kernel.http.inject({ method, url: `${BASE}${path}` });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Record<string, unknown>;
  };
  const count = async () => (await route("GET", "/count")).count as number;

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
    orgId = await createOrg(admin, "Acme");
    await enableOrgExtension(admin, orgId, PLUGIN);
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
  });

  it("serves its public routes and runs its delayed job from the sandboxed child", async () => {
    const start = await count();
    expect(await route("POST", "/inc")).toEqual({ count: start + STEP });
    expect(await route("POST", "/inc")).toEqual({ count: start + 2 * STEP });
    expect(await count()).toBe(start + 2 * STEP);

    // the queued increment runs on the worker, in the child, once
    const { jobId } = (await route("POST", "/inc-later")) as { jobId: string };
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(
      async () => (await count()) === start + 3 * STEP,
      60_000,
      "the delayed increment",
    );
    const { rows } = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM plugin_example_counter.events WHERE job_id = ${jobId}`.execute(
      raw,
    );
    expect(rows).toEqual([{ n: "1" }]);
    await expectIsolated(kernel, PLUGIN);
  });

  it("reports its count through counter@1 as the admin overview reads it", async () => {
    const current = await count();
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
        observations: [expect.objectContaining({ metric: "count", unit: "count", count: current })],
      }),
    ]);
  });
});
