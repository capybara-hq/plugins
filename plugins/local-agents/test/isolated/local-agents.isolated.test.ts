import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb, kernelDb } from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Local Agents on the real isolated tier (5.1e PR 5, core#1519): the packed plugin is a
 * config-declared archive, so the kernel's boot check runs before any grant is read. Under the
 * seam's `deviceAccessFixture` that check leaves the device realm of its host service to
 * activation (`bootAdmission`), which reads the live grant: the kernel starts, the server runs
 * isolated, and the grant carries the device realm (the host service) and the browser realm (the
 * page's client code), never the server. Needs the dedicated Engine and guard state directory of
 * .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "local-agents";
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

describe.skipIf(!configured)("local-agents on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  const logLines: string[] = [];

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "local-agents-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    // throws if the boot check refuses the archive or it does not run isolated
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: {
        [PLUGIN]: {
          conversationTargetFixture: true,
          deviceAccessFixture: true,
          browserFullAccess: true,
        },
      },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: { roles: ["api", "worker"] },
    });
    raw = createDb(kernel.db.adminUrl, 2);
  });

  afterAll(async () => {
    await raw?.destroy();
    await kernel?.close();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("boots as a config-declared archive and runs its server isolated", async () => {
    await expectIsolated(kernel, PLUGIN);
  });

  it("runs under a grant with the device and browser realms, never the server", async () => {
    const grant = await kernelDb(raw)
      .selectFrom("extension_revision_grants")
      .select(["realms"])
      .where("plugin", "=", PLUGIN)
      .where("state", "in", ["approved", "partially_revoked"])
      .executeTakeFirstOrThrow();
    const realms = grant.realms as Record<string, string[]>;
    expect(Object.keys(realms).sort()).toEqual(["browser", "device"]);
    expect(realms.device).toContain("permissions.deviceaccess.host:agents");
  });
});
