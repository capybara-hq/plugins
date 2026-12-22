import { relative, sep } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { balance } from "./tools/ci/src/shards.ts";

class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (!shard || shard.count === 1) return files;
    const specs = files.map((spec) => ({
      spec,
      project: spec.project.name,
      path: relative(root, spec.moduleId).split(sep).join("/"),
    }));
    const selected = balance(specs, shard.count)[shard.index - 1];
    if (!selected) throw new Error(`Invalid test shard ${shard.index}/${shard.count}`);
    return selected.map(({ spec }) => spec);
  }
}

// The "@capybara-hq/source" condition points a plugin's own exports at src, so tests run the
// source, not a possibly stale dist. The rest are Vite's default server conditions (setting
// conditions replaces the defaults, so they are all listed).
const conditions = ["@capybara-hq/source", "module", "node", "development|production"];

const TEST_FILES = ["{plugins,tools}/*/test/**/*.test.ts"];
const EXCLUDED = ["**/node_modules/**"];
const DOCKER_TESTS = "plugins/device-docker/test/**/*.test.ts";
// The real isolated tier (@capybara-hq/testing/isolation): a dedicated user-namespaced Engine and
// a guard state directory, prepared by .github/workflows/isolated-plugins.yml. Elsewhere these
// tests skip (they need CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET and _STATE_DIRECTORY).
const ISOLATED_TESTS = "plugins/*/test/isolated/**/*.isolated.test.ts";

/** What every test project shares (see the comments on each field). */
const shared = {
  // One PostgreSQL + one Valkey per run, handed to workers via env vars: startTestPostgres()
  // creates a database per file on it. CAPYBARA_TEST_NO_SHARED=1 restores per-file containers.
  globalSetup: ["@capybara-hq/testing/global-setup"],
  // The kernel comes from npm and loads the plugin under test with import() of
  // plugins/<name>/src/index.ts (imports written ./x.js). Vitest externalizes node_modules,
  // so that import would run in plain Node, which does not map ./x.js to ./x.ts. Inlining the
  // core packages lets Vite transform them and the dynamic import. The pattern is matched
  // against the resolved file path, not the package name (plugin-tools README).
  server: { deps: { inline: [/\/node_modules\/@capybara-hq\//] } },
  // TEMPORARY (until @capybara-hq/testing's dual-replica children load TypeScript plugins
  // themselves, a fix in capybara-hq/core): the setup file adds tsx to NODE_OPTIONS for the
  // child processes spawned by `*.dual.test.ts` files only. Not `test.env`: vitest builds the
  // fork workers' own environment from it, so every worker and every process any test spawns
  // would load tsx, resolved from that process's cwd.
  setupFiles: ["./vitest.setup.ts"],
};

export default defineConfig({
  resolve: { conditions },
  // No "module" on the server (tests): vitest passes the ssr conditions to the workers as Node's
  // --conditions, and with "module" the externalized dependencies Node loads natively would resolve
  // to "module" esm builds with extensionless imports (@aws-sdk/*, @opentelemetry/api) and fail.
  ssr: { resolve: { conditions: conditions.filter((c) => c !== "module") } },
  test: {
    ...(process.env.CAPYBARA_CI_BALANCE === "1"
      ? { sequence: { sequencer: DurationSequencer } }
      : {}),
    hookTimeout: 120_000,
    // One budget for CI and a developer's machine. A test that starts child processes or Chromium
    // (the browser daemon's restart cases launch it two or three times, the full build on macOS
    // takes seconds each under load) runs past the 5 s default whenever the machine is busy; a
    // test that hangs still fails, only after 30 s.
    testTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          include: [...TEST_FILES],
          exclude: [...EXCLUDED, DOCKER_TESTS, ISOLATED_TESTS],
          ...shared,
        },
      },
      {
        // The device-docker tests start containers and networks all the time; on Linux each new
        // interface makes Chromium drop requests in flight (net::ERR_NETWORK_CHANGED). The browser
        // daemon runs a navigation again at each change within its deadline (pastNetworkChanges),
        // but a page's subresources and timings still suffer, so this group runs after every other
        // one. Other tests start containers too (testcontainers): the browser tests must not
        // depend on a quiet network.
        extends: true,
        test: {
          name: "docker",
          include: [DOCKER_TESTS],
          exclude: [...EXCLUDED, ISOLATED_TESTS],
          sequence: { groupOrder: 1 },
          ...shared,
        },
      },
      {
        // One dedicated Engine and one isolation stack per file: the files run one at a time, and
        // a kernel start that pulls the runtime image and starts the guard takes longer.
        extends: true,
        test: {
          name: "isolated",
          include: [ISOLATED_TESTS],
          exclude: [...EXCLUDED],
          sequence: { groupOrder: 2 },
          fileParallelism: false,
          hookTimeout: 600_000,
          testTimeout: 300_000,
          ...shared,
        },
      },
    ],
  },
});
