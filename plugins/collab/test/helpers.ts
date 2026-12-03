import { fileURLToPath } from "node:url";
import { createDb, startTestKernel, startTestRedis, testKernelConfig } from "@capybara-hq/testing";
import type { CollabDb } from "../src/store/db.js";

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const COLLAB = fileURLToPath(new URL("../src/index.ts", import.meta.url));

/** The plugin's schema (`plugin_<name>`). */
export const SCHEMA = "plugin_collab";

/**
 * Runs the plugin's migrations the way a deployment does: a real kernel loads the extension
 * (auto-approved in tests), which migrates `plugin_collab`; then the kernel stops. The database
 * at `pgUrl` keeps the kernel's and the plugin's schemas.
 */
export async function migrate(pgUrl: string): Promise<void> {
  const rd = await startTestRedis();
  try {
    const k = await startTestKernel(
      testKernelConfig({ pg: pgUrl, redis: rd.url }, { extensions: [COLLAB], roles: ["api"] }),
      { resolveFrom: PLUGIN_DIR },
    );
    await k.close();
  } finally {
    await rd.stop();
  }
}

/** A pool on `pgUrl` whose queries run in `plugin_collab` (what the kernel hands the extension as `ctx.db`). */
export function pluginDb(pgUrl: string): {
  db: CollabDb;
  destroy: () => Promise<void>;
} {
  const raw = createDb(pgUrl, 4) as unknown as CollabDb;
  return { db: raw.withSchema(SCHEMA), destroy: () => raw.destroy() };
}
