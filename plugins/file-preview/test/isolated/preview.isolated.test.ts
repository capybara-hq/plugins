import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
} from "@capybara-hq/testing";
import {
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildUi, type UiManifest } from "../../ui-src/build.js";

/**
 * file-preview on the real isolated tier (@capybara-hq/testing/isolation, plan P3.2): the packed
 * plugin runs isolated without full access. `file-preview@1` is isolatable since catalog 10: the
 * org's previewer list comes from the provider the sandboxed child registered. Its six embeds
 * (`file.preview`) are admitted under the test seam's `embedsFixture` and its public routes run
 * through the kernel's `http.route` path under `httpRoutesFixture` (both until the catalog marks
 * embeds and HTTP isolatable). The child serves the shell `/ui/<id>` and every file of the built
 * app from `ui/` with `node:fs`, out of the read-only package mount, byte for byte. Needs the
 * dedicated Engine and guard state directory of .github/workflows/isolated-plugins.yml; elsewhere
 * it skips.
 */

const PLUGIN = "file-preview";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const UI_DIR = fileURLToPath(new URL("../../ui/", import.meta.url));
const BASE = `/plugins/${PLUGIN}`;
const PREVIEWERS = ["code", "zip", "sheet", "docx", "pdf", "svg"];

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

describe.skipIf(!configured)("file-preview on the isolated tier", () => {
  let stack: IsolationStack;
  let work: string;
  let kernel: IsolatedTestKernel;
  let raw: ReturnType<typeof createDb>;
  let admin: KernelRequest;
  let orgId: string;
  /** The built app, as packed: what the child must serve. */
  let manifest: UiManifest;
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

  const get = (path: string) => kernel.http.inject({ method: "GET", url: `${BASE}${path}` });

  beforeAll(async () => {
    // the app is built output (`ui/`, gitignored) that the package ships: build it, then pack
    manifest = await buildUi(UI_DIR);
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "file-preview-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    kernel = await startIsolatedTestKernel({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { embedsFixture: true, httpRoutesFixture: true } },
      log: { level: "info", write: (line) => logLines.push(line) },
      config: { roles: ["api", "worker"] },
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

  it("lists the six embed previewers the child's file-preview@1 provider registered", async () => {
    const res = await admin({ method: "GET", url: `/api/v1/orgs/${orgId}/file-previewers` });
    expect(res.statusCode, res.body).toBe(200);
    const items = (
      res.json() as { items: { plugin: string; id: string; kind: string; maxBytes: number }[] }
    ).items.filter((i) => i.plugin === PLUGIN);
    expect(items.map((i) => [i.id, i.kind])).toEqual(PREVIEWERS.map((id) => [id, "embed"]));
    for (const i of items) expect(i.maxBytes).toBeGreaterThan(0);
    await expectIsolated(kernel, PLUGIN);
  });

  it("admits the file.preview embeds: the ticket route resolves each one and looks up its file", async () => {
    const mint = (id: string) =>
      admin({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/ui/embeds/${PLUGIN}/${id}/token`,
        // a library file of the caller (no conversation): the kernel resolves the contribution as
        // a loaded file.preview embed of a plugin on in the org before it looks up the file
        payload: { fileId: randomUUID() },
      });
    const code = (body: string) => (JSON.parse(body) as { error: { code: string } }).error.code;
    for (const id of PREVIEWERS) {
      const res = await mint(id);
      expect(res.statusCode, `${id}: ${res.body}`).toBe(404);
      expect(code(res.body), id).toBe("file.not_found");
    }
    // an id the plugin does not contribute stops at the contribution
    const unknown = await mint("nope");
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(code(unknown.body)).toBe("ui.not_found");
  });

  it("serves each previewer's shell from the sandboxed child", async () => {
    const index = await readFile(join(UI_DIR, "index.html"), "utf8");
    for (const id of PREVIEWERS) {
      const res = await get(`/ui/${id}`);
      expect(res.statusCode, `${id}: ${res.body}`).toBe(200);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      // the plugin's policy, beside the kernel's own `frame-ancestors 'self'` on plugin routes
      expect([res.headers["content-security-policy"]].flat()).toContain(
        "sandbox allow-scripts allow-forms; frame-ancestors 'self'",
      );
      expect(res.body).toContain(`<meta name="previewer" content="${id}">`);
      // the built shell, read from the package's ui/ directory, plus the meta tag
      expect(res.body.replace(/\n\s*<meta name="previewer" content="[a-z]+">/, "")).toBe(index);
    }
  });

  it("serves every built asset byte for byte from the read-only package, nothing else", async () => {
    const names = Object.keys(manifest.files).filter((n) => n !== "index.html");
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const res = await get(`/ui/assets/${name}`);
      expect(res.statusCode, name).toBe(200);
      expect(res.headers["content-type"], name).toBe(manifest.files[name]?.contentType);
      expect(createHash("sha256").update(res.rawPayload).digest("hex"), name).toBe(
        manifest.files[name]?.sha256,
      );
    }
    // the shell only at /ui/<id>, never the manifest or an unlisted name
    for (const name of ["index.html", "manifest.json", "nope.js"]) {
      expect((await get(`/ui/assets/${name}`)).statusCode, name).toBe(404);
    }
    // the kernel refuses an encoded separator in a path parameter before the route runs
    const escaped = await get("/ui/assets/%2e%2e%2fpackage.json");
    expect(escaped.statusCode).toBe(400);
    expect(escaped.body).not.toContain('"name"');
    await expectIsolated(kernel, PLUGIN);
  });
});
