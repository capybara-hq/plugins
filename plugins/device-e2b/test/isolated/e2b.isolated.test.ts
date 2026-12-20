import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDb,
  createLocalAccount,
  createOrg,
  enableOrgExtension,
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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import plugin from "../../src/index.js";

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

// Exercise the exact setup gate even on hosts without the isolation Engine.
// A key with no value is still a leak of the field into child config.
it("rejects an apiKey field in child config before registering any transport", async () => {
  const provide = vi.fn();
  await expect(async () =>
    plugin.setup({ config: { apiKey: undefined }, provide } as never),
  ).rejects.toThrow(/child config/);
  expect(provide).not.toHaveBeenCalled();
});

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

  it("admits the brokered {transport: e2b} provider with no apiKey in child config", async () => {
    await expectIsolated(kernel, PLUGIN);
    // The packed setup checks the real child's config before calling provide.
    // The host codec accepts device-e2b only with transport "e2b". Query the
    // serving registry through the device list so a child that skips provide fails.
    const raw = createDb(kernel.db.adminUrl, 2);
    try {
      await createLocalAccount(kernelDb(raw), "admin", "Admin", { superAdmin: true });
    } finally {
      await raw.destroy();
    }
    const admin = await login(kernel, "admin");
    const org = await createOrg(admin, "E2B");
    await enableOrgExtension(admin, org, PLUGIN);
    const response = await admin({ method: "GET", url: `/api/v1/orgs/${org}/devices` });
    expect(response.statusCode).toBe(200);
    expect(response.json().providers).toContainEqual(
      expect.objectContaining({ plugin: PLUGIN, dialIn: false }),
    );
  });
});
