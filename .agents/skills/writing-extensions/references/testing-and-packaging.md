# Writing extensions: Testing, packaging and author lifecycle

Part of [SKILL.md](../SKILL.md).

## Test template (dual-replica)

Use `createDualReplicaHarness` from `@capybara-hq/testing`: two **independent child-process** replicas, with requests strictly alternating (the 1st, 3rd, 5th… go to replica 0). Anything that keeps state in process memory fails here.

```ts
import { fileURLToPath } from "node:url";
import { createDualReplicaHarness, type Harness, startTestPostgres } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

const PLUGIN = fileURLToPath(new URL("../src/index.ts", import.meta.url));
let pgc: Awaited<ReturnType<typeof startTestPostgres>>;
const harnesses: Harness[] = [];

beforeAll(async () => { pgc = await startTestPostgres(); });
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.stop())); });
afterAll(async () => { await pgc?.stop(); });

it("alternating requests to the two replicas give a consistent result", async () => {
  const h = await createDualReplicaHarness({
    extensions: [PLUGIN],
    pgUrl: pgc.url,
    extensionConfig: { "my-plugin": { step: 2 } }, // optional: deployment-level config
  });
  harnesses.push(h);
  for (let i = 0; i < 5; i++) await h.request("/plugins/my-plugin/inc", { method: "POST" });
  const r = await h.request("/plugins/my-plugin/count");
  expect(((await r.json()) as { count: number }).count).toBe(10);
});
```

- `h.request` results carry `replica` (0 / 1, from the `x-capybara-replica` header); when you `fetch` a replica directly by `h.replicas[i].port`, use `replicaOf(res)` to confirm where it landed (e.g. an SSE connection). `h.kill(i)` SIGKILLs replica i to test takeover. The `config` option deep-merges extra kernel config into both replicas (e.g. `config: { auth: { cookieSecure: false } }`). Each harness has its own Redis; `stop()` when done; `pgUrl` lets several harnesses share one PG container.
- Queue jobs run asynchronously: poll until the expected value arrives (`waitFor`), never `sleep` a fixed time.
- Tests go in `plugins/<name>/test/`. **Run a single test from the repository root**: `pnpm exec vitest run plugins/<name>/test/<file>`. The root vitest config inlines the core packages from `node_modules` (`server.deps.inline: [/\/node_modules\/@capybara-hq\//]`) so the in-process kernel can load the plugin from `src/index.ts` and resolve its relative `./x.js` imports, and sets `NODE_OPTIONS=--import tsx` in the test environment so the replicas dual-replica tests start as child processes can do the same (and load the TypeScript fake extensions of `@capybara-hq/testing`); running from a package directory skips that and the replicas fail to load.

**Through a real kernel** (sign-in, orgs, agents, conversations driven by model-fake): `@capybara-hq/testing` also has `startTestKernel(testKernelConfig(urls, { extensions }), { resolveFrom })` for one in-process kernel (`k.http.inject`), `createLocalAccount`, `login`, `joinOrg`, `createOrg` / `enableModelProviders` / `createAgent` / `createConversation` / `postMessage`, `eventsOf` / `waitForEvent` / `waitForTerminal` / `waitFor`, `cardRecorded`, `truncateTables`, `openSse`, `pidOwningLocalPort`, `createDb` + `kernelDb` (the kernel's tables, typed) and kernel texts to assert on (`UNKNOWN_RESULT_TEXT`, the sandbox notices, queue names). Load model-fake by package name (`"@capybara-hq/plugin-model-fake"`, a devDependency of the plugin) with `resolveFrom` set to the plugin directory; model-fake's `tool:<key>:<json>` message makes the model call a tool. Model providers are opt-in per org like every other extension: before a test saves or runs an agent in a new org, call `enableModelProviders(req, orgId, ["model-fake"])` (or `PUT /api/v1/orgs/:orgId/extensions/model-fake` with `{ enabled: true }` in a dual-replica test), else the agent is refused with `agent.model_unavailable`. A plugin test imports only the SDK, `@capybara-hq/testing`, model-fake and the plugin's own files (rule `plugin-test-imports`); a missing kernel facility is exported by `@capybara-hq/testing` (ask in core). Examples: `plugins/example-board/test/board-events.dual.test.ts`, `plugins/slack/test/kernel/`.

**Shared test containers**: with `@capybara-hq/testing/global-setup` as the vitest `globalSetup`, one PostgreSQL and one Valkey start per run; `startTestPostgres()` then returns a fresh database on the shared server (`stop()` drops it), and a harness without `pgUrl` uses it too. Redis stays one container per caller by default (bus channels ignore the database number); `startTestRedis({ shared: true })` only in files where nothing subscribes to the bus. Never query cluster-wide views (`pg_stat_activity`, `pg_locks`) without filtering to `current_database()`. `CAPYBARA_TEST_NO_SHARED=1` restores per-file containers; `CAPYBARA_TEST_CONTAINER_STARTS` changes the cap of 4 concurrent container starts.

## Extension packages (npm-pack tgz)

An extension ships in a plugin package: an npm-pack tgz whose `.capybara-plugin/plugin.json` carries an `extension` section (layout and fields: `.agents/skills/writing-plugins`). The plugin directory **must have a source `.capybara-plugin/plugin.json`** (`schemaVersion`, `name` equal to the extension name, `version`, `publisher`, `description`, …; without `extension`, which the packer writes). `capybara-plugin pack <dir> [--out <dir>]` packs one, `pnpm pack-plugins` (`capybara-plugin pack --all .`) packs all (output `artifacts/plugins/`); `pnpm check` requires every plugin to pack and pass the kernel's package readers (`plugin-pack`). A tgz in the pre-0.1.0 format (a `capybara` section in `package.json`, no `.capybara-plugin/plugin.json`) is an ordinary invalid package (`extension.package_invalid` / `catalog.invalid_manifest`, the message names the missing `.capybara-plugin/plugin.json`); repack it.

- esbuild bundles `src/index.ts` into single-file ESM `dist/index.mjs` with all third-party dependencies inside; only `@capybara-hq/plugin-sdk` and `zod` (including subpaths) are provided by the host; Node built-ins become `node:*`. A dependency that cannot be bundled (not installed, a native `*.node`) fails packing.
- **Dynamic `import()` only takes literals**; `import(variable)` is rejected by packing and installation.
- The manifest `version` equals `package.json` and `plugin.json` (`capybara-plugin sync-versions` copies it after `changeset version`); the manifest `name` equals the plugin name; `migrations` must resolve to the plugin root's `migrations/` (`"../migrations"`); a root `ui/` is carried as is. The generated `package.json` has `peerDependencies` equal to the manifest `sdk` range (which needs an upper bound).
- `extension.manifest` in `plugin.json` is the static manifest: review reads only it and the migration SQL, and at load time it is compared with the real module (`manifest_mismatch`). So the manifest (permissions, `secret` / `hot` of config fields) **cannot depend on the runtime environment**.
- The package carries `README.md`, `LICENSE` (the plugin's own, else the repository's), a `NOTICE` next to that `LICENSE`, every plain root file listed in `package.json` `files` (e.g. a root `app-manifest.yaml`; the `guides/<id>.md` documents of `plugin.json` `setupGuides` ship on their own), and `THIRD-PARTY-NOTICES.txt` for bundled dependencies. Other `files` entries (directories, globs) are not shipped and are reported (`plugin-pack-dropped`). `description` / `repository` / `homepage` / `keywords` pass through.
- The generated package has no install scripts, `dependencies` or `node_modules/`; kernels reject those, path escapes, links and oversize packages at install.
- **Publishing to npm**: this repository publishes every `plugins/*` package except `example-*` (private) with `capybara-plugin release`, as the packed tgz, with npm provenance. Each `package.json` needs `repository` `{ type: "git", url: "git+https://github.com/capybara-hq/plugins.git", directory: "plugins/<name>" }` (equal to the root `package.json`'s `repository.url`; provenance rejects a mismatch), `description`, `license` and an https `homepage` (`plugin-release-metadata`). A version bump goes through a changeset.

### Lifecycle as an author sees it

Deployments install, enable, disable, upgrade and uninstall extensions without restarting (desired state in PG, each replica converges). What that means for your code:

- When switching versions **the new version loads first and the old one is revoked after**; a replica that fails to load the new version keeps the old one and retries. If the new version's permissions exceed the snapshot it waits for approval while the old one runs.
- **Migrations expand during version overlap.** Add tables, columns and indexes while old and new versions can run on different replicas. Contract in a later reviewed release after the old readers, writers and workers have drained. See `.agents/skills/writing-migrations`. Touch only the `plugin_<name>` schema and avoid `DO` blocks. One replica runs a migration under an advisory lock while others wait.
- **Downgrade** only goes back to a version whose migration files have all been run unchanged.
- Disabling / uninstalling keeps data (schema, secrets, org config, permission snapshot) for a reinstall.
- **An extension name belongs to the npm package that first installed it**; another package with the same extension name is refused (`extension.name_conflict`). Changing the npm package name means changing the extension name.
- Bootstrap plugins (`openai-compatible`, `object-store-s3`) are pinned by version and sha512 in core's `packages/kernel/bootstrap.json` and installed offline by every deployment; `required` ones are enabled in every org and cannot be disabled. A release of one needs core's pin updated: see [core AGENTS.md](https://github.com/capybara-hq/core/tree/main/AGENTS.md).
