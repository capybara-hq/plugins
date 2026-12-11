import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "@capybara-hq/testing";
import {
  expectIsolated,
  expectStopsServing,
  type IsolationStack,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * todo on the real isolated tier (@capybara-hq/testing/isolation, plan P2.1): packed as published,
 * started without fixture trust or auto-approval, its migrations applied with its own login, and a
 * revocation on one replica stopping both. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "todo";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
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

describe.skipIf(!configured)("todo on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let archive: string;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "todo-isolated-"));
    archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
  });

  afterAll(async () => {
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("runs isolated, with its tables in its own schema", async () => {
    // throws unless the archive runs isolated (full access is never granted)
    const kernel = await startIsolatedTestKernel({ stack, extensions: [archive] });
    try {
      await expectIsolated(kernel, PLUGIN);
      const db = createDb(kernel.db.adminUrl, 1);
      try {
        const { rows } = await sql<{ table_name: string }>`
          SELECT table_name FROM information_schema.tables
          WHERE table_schema = ${`plugin_${PLUGIN}`} ORDER BY table_name`.execute(db);
        expect(rows.length).toBeGreaterThan(0);
      } finally {
        await db.destroy();
      }
    } finally {
      await kernel.close();
    }
  });

  it("stops serving on both replicas after a revocation on one", async () => {
    // both replicas apply the migrations to one database: a second run is a no-op
    const harness = await startIsolatedDualReplica({ stack, extensions: [archive] });
    try {
      const [a, b] = harness.replicas;
      expect(await b.executionTier(PLUGIN)).toBe("isolated");
      await b.dropHints();
      const sent = performance.now();
      await a.revokeGrant(PLUGIN, { reason: "isolated plugins CI" });
      await expectStopsServing(a, PLUGIN, { withinMs: 15_000 });
      const sibling = await expectStopsServing(b, PLUGIN, { withinMs: 15_000 });
      console.info(
        `todo: the sibling replica stopped serving ${Math.round(performance.now() - sent)} ms after the revocation request (${Math.round(sibling)} ms of polling)`,
      );
    } finally {
      await harness.stop();
    }
  });
});
