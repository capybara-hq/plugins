import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, it } from "vitest";

const PLUGIN = "device-e2b";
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

describe.skipIf(!configured)("device-e2b on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "device-e2b-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    // throws if the boot check refuses the archive or it does not run isolated
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: {
        [PLUGIN]: {
          deviceProviderFixture: true,
        },
      },
      config: {
        roles: ["api", "worker"],
        extensionConfig: {
          [PLUGIN]: {
            apiKey: "test-only",
            apiUrl: "https://api.e2b.invalid",
            domain: "e2b.invalid",
            template: "cap-v2",
            timeoutSeconds: 3600,
            domainAllowlist: true,
          },
        },
      },
    });
  });

  afterAll(async () => {
    await kernel?.close();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("boots as a config-declared archive and runs its server isolated", async () => {
    await expectIsolated(kernel, PLUGIN);
  });
});
