import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectIsolated,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * theme-cyberpunk on the real isolated tier (@capybara-hq/testing/isolation, plan P2.1): its server
 * runs isolated, and its client (realm `inPage`, the HUD and the stylesheet) runs in the page only
 * with the browser realm's full access granted beside it (`browserFullAccess`). Without that grant
 * the harness grants nothing and the kernel refuses the archive. Needs the dedicated Engine and
 * guard state directory of .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "theme-cyberpunk";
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

describe.skipIf(!configured)("theme-cyberpunk on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let archive: string;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "theme-isolated-"));
    archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
  });

  afterAll(async () => {
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("runs its server isolated with its in-page client granted the browser realm", async () => {
    const kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { browserFullAccess: true } },
    });
    try {
      await expectIsolated(kernel, PLUGIN);
    } finally {
      await kernel.close();
    }
  });

  it("is refused without the browser realm's grant: nothing grants full access on its own", async () => {
    await expect(startIsolatedTestKernel({ stack, extensions: [archive] })).rejects.toThrow(
      /browser/,
    );
  });
});
