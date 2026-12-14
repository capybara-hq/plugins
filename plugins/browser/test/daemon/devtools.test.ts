import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DeviceAccessCtx,
  ExtensionContext,
  SiteAccessAsk,
  ToolCallContext,
  ToolHandler,
} from "@capybara-hq/plugin-sdk";
import type { BrowserContext } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchChromium } from "../../daemon/chromium.js";
import { evaluateSite, parseOrigin } from "../../daemon/devtools-site.js";
import { loopbackGrantHostOf } from "../../daemon/loopback.js";
import type { SiteAccessApproval, SiteAccessChallenge } from "../../daemon/protocol.js";
import browser from "../../src/index.js";
import * as service from "../../src/service.js";
import {
  conv,
  openViewer,
  rawRequest,
  removeDir,
  request,
  startFixtureServer,
  startTestDaemon,
  TEST_ENV,
  type TestDaemon,
} from "./helpers.js";

let fixture: Awaited<ReturnType<typeof startFixtureServer>>;
let daemon: TestDaemon;
let chromium: BrowserContext;
let workspace: string;

beforeAll(async () => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "cbd-devtools-")));
  fixture = await startFixtureServer({
    "/": `<!doctype html><title>Developer tools</title><h1>Report text</h1>
<script>
  console.warn("fixture warning");
  for (let seq = 1; seq <= 510; seq++) console.log("ring entry", seq);
  console.error("last message " + "x".repeat(2000));
</script>
<script>throw new Error("fixture exception");</script>
<script>fetch("/api?view=summary", { headers: { "X-Fixture": "test-request-header" } }).then(() => {
  document.body.insertAdjacentHTML("beforeend", "<p>Request complete</p>");
});</script>`,
    "/site": (_req, res) => {
      res
        .writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": [
            "httpOnlyFixture=synthetic-private; HttpOnly; Path=/",
            "visible=hello; Path=/",
          ],
        })
        .end(`<!doctype html><title>Site fixture</title><h1>Site fixture</h1>
<script>localStorage.setItem("theme", "dark"); sessionStorage.setItem("form", "draft");</script>`);
    },
    "/auth": (_req, res) => {
      res
        .writeHead(401, { "WWW-Authenticate": 'Basic realm="Developer tools fixture"' })
        .end("Sign in");
    },
    "/opaque": (_req, res) => {
      res
        .writeHead(200, {
          "Content-Type": "text/html",
          "Content-Security-Policy": "sandbox allow-scripts",
        })
        .end("<!doctype html><title>Opaque document</title>");
    },
    "/form": `<!doctype html><form action="/submitted">
<input aria-label="Query" name="q" value="initial">
<input aria-label="Enabled" type="checkbox"></form>`,
    "/drag-html": `<!doctype html><title>Drag fixture</title>
<button draggable="true" id="item">Item</button><button id="dest">Drop target</button><p id="result"></p>
<script>
document.getElementById("item").ondragstart = (event) => event.dataTransfer.setData("text/plain", "item");
document.getElementById("dest").ondragover = (event) => event.preventDefault();
document.getElementById("dest").ondrop = (event) => {
  event.preventDefault(); document.getElementById("result").textContent = "Dropped " + event.dataTransfer.getData("text/plain");
};
</script>`,
    "/drag": `<!doctype html><canvas width="300" height="100"></canvas><p id="status"></p>
<script>document.querySelector("canvas").addEventListener("mouseup", (e) => {
  document.getElementById("status").textContent = "Dragged to " + e.clientX;
});</script>`,
    "/api": (_req, res) =>
      res.writeHead(500, { "X-Fixture": "test-response-header" }).end("test-response-body"),
  });
  daemon = await startTestDaemon({
    env: { ...TEST_ENV, CAPYBARA_SERVICE_WORKSPACE: workspace },
    launch: async (plan, hooks) => {
      chromium = await launchChromium(
        {
          ...plan,
          args: [
            ...plan.args,
            "--host-resolver-rules=MAP remote.test 127.0.0.1, MAP second.test 127.0.0.1",
            // Clipboard permission requires a secure context. Only this local fixture is trusted.
            `--unsafely-treat-insecure-origin-as-secure=${fixture.url.replace("127.0.0.1", "second.test")}`,
          ],
        },
        hooks,
      );
      return chromium;
    },
  });
});

afterAll(async () => {
  await daemon?.stop();
  await fixture?.close();
  if (daemon) removeDir(daemon.stateDir);
  if (workspace) removeDir(workspace);
});

const owner = conv("devtools");
const run = (op: Parameters<typeof request>[1], of = owner) => request(daemon.socketPath, op, of);

it("saves a PDF with text and allocates a new filename on collision", async () => {
  expect(await run({ op: "navigate", url: fixture.url })).toMatchObject({ ok: true });
  const saved = await run({ op: "pdf", name: "report" });
  if (!saved.ok) throw new Error(saved.message);
  expect(saved).toMatchObject({
    ok: true,
    text: expect.stringContaining(join(workspace, "downloads", "report.pdf")),
  });
  expect(await run({ op: "pdf", name: "report" })).toMatchObject({
    ok: true,
    text: expect.stringContaining(join(workspace, "downloads", "report (1).pdf")),
  });
  const pdf = readFileSync(join(workspace, "downloads", "report.pdf"));
  expect(pdf.toString("ascii", 0, 5)).toBe("%PDF-");
  expect(pdf.includes(Buffer.from("/ToUnicode"))).toBe(true);
});

it("drops an oversized PDF without leaving a partial download", async () => {
  const d = await startTestDaemon({
    env: { ...TEST_ENV, CAPYBARA_SERVICE_WORKSPACE: workspace, BROWSER_DOWNLOAD_MAX_BYTES: "100" },
  });
  try {
    await request(d.socketPath, { op: "navigate", url: fixture.url });
    expect(await request(d.socketPath, { op: "pdf", name: "oversized" })).toMatchObject({
      ok: false,
      message: expect.stringContaining("100-byte download limit"),
    });
    expect(existsSync(join(workspace, "downloads", "oversized.pdf"))).toBe(false);
    expect(
      readdirSync(join(d.stateDir, "downloads-tmp")).some((name) => name.startsWith("pdf-")),
    ).toBe(false);
  } finally {
    await d.stop();
    removeDir(d.stateDir);
  }
});

it("returns bounded console entries with a cursor and stable tab ownership", async () => {
  await run({ op: "navigate", url: fixture.url });
  const all = await run({ op: "console", sinceSeq: 0, limit: 200 });
  expect(all).toMatchObject({ ok: true });
  if (!all.ok) throw new Error(all.message);
  expect(all.text).toMatch(/\d+ entries dropped/);
  expect(all.text).toMatch(/Next: sinceSeq \d+\./);
  expect(all.text?.length).toBeLessThanOrEqual(20_000);
  const error = await run({ op: "console", level: "error", textContains: "fixture exception" });
  expect(error).toMatchObject({ ok: true, text: expect.stringContaining("fixture exception") });
  const other = await run({ op: "console", level: "error" }, conv("unrelated"));
  expect(other).toMatchObject({ ok: true });
  if (!other.ok) throw new Error(other.message);
  expect(other.text).not.toContain("fixture exception");
});

it("records request metadata and omits headers and bodies", async () => {
  await run({ op: "navigate", url: fixture.url });
  await run({ op: "wait", text: "Request complete", timeoutMs: 4000 });
  const network = await run({ op: "network", failedOnly: true, urlContains: "/api" });
  expect(network).toMatchObject({
    ok: true,
    text: expect.stringMatching(/GET 500 fetch.*\/api\?view=summary/),
  });
  expect(JSON.stringify(network)).not.toMatch(
    /test-request-header|test-response-header|test-response-body/,
  );
});

it("validates every form field before typing and does not submit while filling", async () => {
  await run({ op: "navigate", url: `${fixture.url}/form` });
  const snap = await run({ op: "snapshot" });
  if (!snap.ok) throw new Error(snap.message);
  const textbox = snap.text?.match(/textbox "Query" \[ref=(\w+)\]/)?.[1];
  const checkbox = snap.text?.match(/checkbox "Enabled" \[ref=(\w+)\]/)?.[1];
  if (!textbox || !checkbox) throw new Error(snap.text);
  expect(
    await run({
      op: "fill_form",
      fields: [
        { ref: textbox, value: "updated" },
        { ref: checkbox, value: "true" },
      ],
    }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("pass true or false") });
  const unchanged = await run({ op: "snapshot" });
  expect(unchanged).toMatchObject({ ok: true, text: expect.stringContaining(": initial") });
  expect(
    await run({
      op: "fill_form",
      fields: [
        { ref: textbox, value: "updated" },
        { ref: checkbox, value: true },
      ],
    }),
  ).toMatchObject({ ok: true, page: { url: `${fixture.url}/form` } });
  expect(await run({ op: "snapshot" })).toMatchObject({
    ok: true,
    text: expect.stringMatching(/checkbox "Enabled".*\[checked\][\s\S]*|: updated/),
  });
});

it("drags across a canvas in viewport coordinates", async () => {
  await run({ op: "navigate", url: `${fixture.url}/drag` });
  expect(await run({ op: "drag_at", fromX: 20, fromY: 20, toX: 200, toY: 40 })).toMatchObject({
    ok: true,
  });
  expect(await run({ op: "snapshot" })).toMatchObject({
    ok: true,
    text: expect.stringContaining("Dragged to 200"),
  });
});

it("pins scripts to a real loopback document and supports element refs", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  expect(
    await run({ op: "evaluate", expression: "Promise.resolve(document.title)" }),
  ).toMatchObject({
    ok: true,
    text: expect.stringContaining('"Site fixture"'),
  });
  const snapshot = await run({ op: "snapshot" });
  if (!snapshot.ok) throw new Error(snapshot.message);
  const ref = snapshot.text?.match(/heading "Site fixture".*\[ref=(\w+)\]/)?.[1];
  if (!ref) throw new Error(snapshot.text);
  expect(await run({ op: "evaluate", expression: "return el.tagName", ref })).toMatchObject({
    ok: true,
    text: expect.stringContaining('"H1"'),
  });
  await run({ op: "navigate", url: `${fixture.url}/opaque` });
  expect(await run({ op: "evaluate", expression: "document.title" })).toMatchObject({
    ok: false,
    error: "site_access",
  });
});

const approve = (ask: SiteAccessChallenge): SiteAccessApproval => ({
  action: ask.action,
  origin: ask.origin,
  detailSha256: createHash("sha256").update(ask.detail, "utf8").digest("hex"),
  source: "human",
});

it("binds a once approval to exact active origin, action and script", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const scope = conv("site-access");
  const op = { op: "evaluate", expression: "document.title = 'Local fixture marker'" } as const;
  const send = (siteAccess: ReturnType<typeof approve>, expression: string = op.expression) =>
    rawRequest(daemon.socketPath, { ...scope, ...op, siteAccess, expression });
  expect(await run({ op: "navigate", url: `${foreign}/site` }, scope)).toMatchObject({ ok: true });
  const challenge = await run(op, scope);
  expect(challenge).toMatchObject({
    ok: false,
    error: "site_access",
    siteAccess: { action: "evaluate", origin: foreign, detail: op.expression },
  });
  expect(await run({ op: "snapshot" }, scope)).toMatchObject({
    ok: true,
    page: { title: "Site fixture" },
  });
  const approved = approve({ action: "evaluate", origin: foreign, detail: op.expression });
  expect(await send({ ...approved, action: "storage-read" })).toMatchObject({
    ok: false,
    error: "site_access",
  });
  expect(await send({ ...approved, origin: foreign.replace("http:", "https:") })).toMatchObject({
    ok: false,
    error: "site_access",
  });
  expect(await send(approved, "document.title = 'Changed marker'")).toMatchObject({
    ok: false,
    error: "site_access",
  });
  expect(await send(approved)).toMatchObject({ ok: true, page: { title: "Local fixture marker" } });
  const second = fixture.url.replace("127.0.0.1", "second.test");
  await run({ op: "navigate", url: `${second}/site` }, scope);
  expect(
    await rawRequest(daemon.socketPath, {
      ...scope,
      ...op,
      siteAccess: approved,
      siteGrants: [{ action: "evaluate", origin: second }],
    }),
  ).toMatchObject({
    ok: false,
    error: "site_access",
    message: expect.stringContaining("page moved"),
  });
  await run({ op: "navigate", url: `${fixture.url}/site` }, scope);
  expect(await send(approved)).toMatchObject({ ok: false, error: "site_access" });
  expect(await run({ op: "snapshot" }, scope)).toMatchObject({
    ok: true,
    page: { title: "Site fixture" },
  });
});

it("carries a site decision through extension setup to the exact daemon origin", async () => {
  const origin = fixture.url.replace("127.0.0.1", "remote.test");
  const second = fixture.url.replace("127.0.0.1", "second.test");
  const scope = conv("extension-site-access");
  const input = { expression: "document.title = 'Approved fixture evaluation'" };
  const handlers = new Map<string, ToolHandler>();
  const challenges: SiteAccessAsk[] = [];
  const call: ToolCallContext = {
    ...scope,
    orgId: "org",
    accountId: "owner",
    ownerAccountId: "owner",
    agentId: "agent",
    callId: "evaluate",
    signal: new AbortController().signal,
  };
  const access = {
    async ensureService(_call, spec) {
      return { name: spec.name, state: "running", startedAt: null, stateDir: daemon.stateDir };
    },
    async request(_call, req) {
      const body: unknown = JSON.parse(new TextDecoder().decode(req.body));
      return new TextEncoder().encode(JSON.stringify(await rawRequest(daemon.socketPath, body)));
    },
    reportBlockedHosts() {},
    async siteGrants() {
      return [];
    },
    async loopbackPorts() {
      return [];
    },
    async requestSiteAccess(receivedCall, ask) {
      expect(receivedCall).toBe(call);
      challenges.push(ask);
    },
  } satisfies Pick<
    DeviceAccessCtx,
    | "ensureService"
    | "request"
    | "reportBlockedHosts"
    | "siteGrants"
    | "loopbackPorts"
    | "requestSiteAccess"
  >;
  const spec = vi.spyOn(service, "serviceSpecLoader").mockReturnValue(async () => ({
    name: "browser",
    runtime: "node",
    args: [],
    entry: "daemon.mjs",
    files: {},
  }));
  try {
    const context = {
      deviceAccess: access,
      http: { registerRouter() {} },
      tools: {
        register: (tool, handler) => void handlers.set(tool.name, handler),
      },
    } satisfies Pick<ExtensionContext, "http" | "tools"> & { deviceAccess: typeof access };
    await browser.setup(context as unknown as ExtensionContext);
    const evaluate = handlers.get("browser_evaluate");
    if (!evaluate) throw new Error("browser_evaluate is missing after extension setup");

    await run({ op: "navigate", url: `${origin}/site` }, scope);
    await expect(evaluate(input, call)).rejects.toThrow(/an approval was requested/i);
    expect(challenges).toEqual([
      { action: "evaluate", service: "browser", origin, detail: input.expression },
    ]);
    const [challenge] = challenges;
    if (!challenge) throw new Error("missing site access challenge");
    const approvedCall = { ...call, siteAccess: approve(challenge) };
    await expect(evaluate(input, approvedCall)).resolves.toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Approved fixture evaluation") }],
    });

    await run({ op: "navigate", url: `${second}/site` }, scope);
    await expect(evaluate(input, approvedCall)).rejects.toThrow(/page moved/i);
    expect(challenges).toHaveLength(1);
    expect(await run({ op: "snapshot" }, scope)).toMatchObject({
      ok: true,
      page: { title: "Site fixture" },
    });
  } finally {
    spec.mockRestore();
  }
});

it("uses site grants only for the matching action and request and keeps HttpOnly values hidden", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url: `${foreign}/site` }, scope)).toMatchObject({ ok: true });
  const op = { op: "storage", action: "list", kinds: ["cookies"] } as const;
  const send = (action: "storage-read" | "storage-clear", expiresAt?: string) =>
    rawRequest(daemon.socketPath, {
      ...scope,
      ...op,
      siteGrants: [{ action, origin: foreign, expiresAt }],
    });
  expect(await send("storage-clear")).toMatchObject({
    ok: false,
    error: "site_access",
    siteAccess: { action: "storage-read", origin: foreign },
  });
  expect(await send("storage-read")).toMatchObject({ ok: false, error: "site_access" });
  expect(await send("storage-read", "invalid")).toMatchObject({ ok: false, error: "site_access" });
  expect(await send("storage-read", "2000-01-01T00:00:00.000Z")).toMatchObject({
    ok: false,
    error: "site_access",
  });
  const read = await send("storage-read", "2099-01-01T00:00:00.000Z");
  expect(read).toMatchObject({
    ok: true,
    text: expect.stringContaining("Ran under this conversation"),
  });
  if (!read.ok) throw new Error(read.message);
  expect(read.text).toContain("(HttpOnly: value hidden)");
  expect(read.text).not.toContain("synthetic-private");
  const again = await run({ ...op, kinds: ["cookies"] }, scope);
  expect(again).toMatchObject({ ok: false, error: "site_access" });
  const other = foreign.replace("remote.test", "second.test");
  const unrelated = await run({ ...op, kinds: ["cookies"], origin: other }, scope);
  expect(unrelated).toMatchObject({ ok: false });
  expect(unrelated).not.toHaveProperty("siteAccess");
});

it("reports a clipboard crossing before changing any permissions in the same call", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "second.test");
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url: `${foreign}/site` }, scope)).toMatchObject({ ok: true });
  const op = {
    op: "permissions",
    action: "grant",
    permissions: ["clipboard-read", "notifications"],
  } as const;
  const ask = await run({ ...op, permissions: [...op.permissions] }, scope);
  expect(ask).toMatchObject({
    ok: false,
    error: "site_access",
    siteAccess: {
      action: "permission-grant",
      origin: foreign,
      detail: expect.stringContaining("clipboard-read"),
    },
  });
  expect(await run({ op: "permissions", action: "list" }, scope)).toMatchObject({
    ok: true,
    text: expect.stringContaining("none"),
  });
  if (ask.ok || !ask.siteAccess) throw new Error("Expected a clipboard permission challenge.");
  const allowed = await rawRequest(daemon.socketPath, {
    ...scope,
    ...op,
    siteAccess: approve(ask.siteAccess),
  });
  if (!allowed.ok) throw new Error(allowed.message);
  expect(allowed.text).toContain('"clipboard-read"');
});

it("reports HttpOnly cookies without their values and clears only matching site storage", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  const stored = await run({ op: "storage", action: "list" });
  expect(stored).toMatchObject({ ok: true });
  if (!stored.ok) throw new Error(stored.message);
  expect(stored.text).toContain('"httpOnlyFixture"');
  expect(stored.text).toContain("(HttpOnly: value hidden)");
  expect(stored.text).toContain('"hello"');
  expect(stored.text).toContain('"dark"');
  expect(stored.text).toContain('"draft"');
  expect(JSON.stringify(stored)).not.toContain("synthetic-private");
  expect(await run({ op: "storage", action: "clear", name: "theme" })).toMatchObject({ ok: true });
  const after = await run({ op: "storage", action: "list" });
  if (!after.ok) throw new Error(after.message);
  expect(after.text).not.toContain('"theme"');
  expect(after.text).toContain('"draft"');
});

it("keeps viewport geometry per conversation and rejects points outside it", async () => {
  const mobile = conv("mobile");
  await run({ op: "navigate", url: `${fixture.url}/site` }, mobile);
  expect(await run({ op: "viewport", preset: "phone" }, mobile)).toMatchObject({
    ok: true,
    page: { viewport: { width: 390, height: 844, mobile: true } },
  });
  expect(
    await run({ op: "evaluate", expression: "[screen.width, devicePixelRatio]" }, mobile),
  ).toMatchObject({ ok: true, text: expect.stringContaining("[390,2]") });
  expect(await run({ op: "click_at", x: 400, y: 10 }, mobile)).toMatchObject({
    ok: false,
    message: expect.stringContaining("390x844"),
  });
  await run({ op: "navigate", url: `${fixture.url}/site` });
  expect(await run({ op: "evaluate", expression: "screen.width" })).toMatchObject({
    ok: true,
    text: expect.stringContaining("1280"),
  });
  expect(
    await run({ op: "tabs", action: "open", url: `${fixture.url}/site` }, mobile),
  ).toMatchObject({ ok: true, page: { viewport: { width: 390 } } });
});

it("emulates location by conversation and reports only approved permission names", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  const grant = await run({
    op: "permissions",
    action: "grant",
    permissions: ["geolocation", "camera", "microphone", "clipboard-read"],
    geolocation: { latitude: 31.2, longitude: 121.5 },
  });
  if (!grant.ok) throw new Error(grant.message);
  expect(grant.text).toContain('"camera"');
  const locate = `new Promise(resolve => navigator.geolocation.getCurrentPosition(
    ({ coords }) => resolve([coords.latitude, coords.longitude]), ({ code }) => resolve(code)
  ))`;
  expect(await run({ op: "evaluate", expression: locate })).toMatchObject({
    ok: true,
    text: expect.stringContaining("[31.2,121.5]"),
  });
  const mediaPermissions = await run({
    op: "evaluate",
    expression:
      'Promise.all(["camera", "microphone", "clipboard-read"].map(async name => (await navigator.permissions.query({name})).state))',
  });
  expect(mediaPermissions).toMatchObject({
    ok: true,
    text: expect.stringContaining('["granted","granted","granted"]'),
  });
  const other = conv("different-position");
  await run({ op: "navigate", url: `${fixture.url}/site` }, other);
  expect(await run({ op: "evaluate", expression: locate }, other)).toMatchObject({
    ok: true,
    text: expect.stringContaining("Result: 2"),
  });
  expect(
    await run({ op: "permissions", action: "revoke", permissions: ["camera"], geolocation: null }),
  ).toMatchObject({ ok: true });
  expect(await run({ op: "evaluate", expression: locate })).toMatchObject({
    ok: true,
    text: expect.stringContaining("Result: 2"),
  });
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  await run({ op: "navigate", url: `${foreign}/site` });
  expect(
    await run({ op: "permissions", action: "grant", permissions: ["clipboard-read"] }),
  ).toMatchObject({ ok: false, error: "site_access" });
});

it("reads shared localStorage for an explicitly named loopback origin without sharing sessionStorage", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  await run({ op: "navigate", url: `${fixture.url.replace("127.0.0.1", "remote.test")}/site` });
  const local = await run({ op: "storage", action: "list", origin: fixture.url });
  if (!local.ok) throw new Error(local.message);
  expect(local.text).toContain('localStorage "theme" = "dark"');
  expect(local.text).not.toContain("sessionStorage");
  expect(
    await run({
      op: "storage",
      action: "clear",
      kinds: ["localStorage"],
      name: "theme",
      origin: fixture.url,
    }),
  ).toMatchObject({ ok: true });
  const after = await run({
    op: "storage",
    action: "list",
    kinds: ["localStorage"],
    origin: fixture.url,
  });
  expect(after).toMatchObject({ ok: true, text: expect.stringContaining("No matching entries.") });
});

it("drags an HTML draggable element onto another ref", async () => {
  await run({ op: "navigate", url: `${fixture.url}/drag-html` });
  const snapshot = await run({ op: "snapshot" });
  if (!snapshot.ok) throw new Error(snapshot.message);
  const fromRef = snapshot.text?.match(/button "Item" \[ref=(\w+)\]/)?.[1];
  const toRef = snapshot.text?.match(/button "Drop target" \[ref=(\w+)\]/)?.[1];
  if (!fromRef || !toRef) throw new Error(snapshot.text);
  expect(await run({ op: "drag", fromRef, toRef })).toMatchObject({ ok: true });
  expect(await run({ op: "snapshot" })).toMatchObject({
    ok: true,
    text: expect.stringContaining("Dropped item"),
  });
});

it("restores the conversation viewport after takeover and daemon restart", async () => {
  let d: TestDaemon | undefined;
  let stateDir: string | undefined;
  const scope = conv("restore-viewport");
  try {
    d = await startTestDaemon();
    stateDir = d.stateDir;
    const send = (op: Parameters<typeof request>[1]) => {
      if (d === undefined) throw new Error("Test daemon is down");
      return request(d.socketPath, op, scope);
    };
    await send({ op: "navigate", url: `${fixture.url}/site` });
    await send({ op: "viewport", preset: "tablet" });
    await send({ op: "permissions", action: "grant", geolocation: { latitude: 3, longitude: 4 } });
    const viewer = await openViewer(d.socketPath, { maxWidth: 640, maxHeight: 900 }, scope);
    try {
      await viewer.next(
        (m) => m.t === "state" && m.viewport.width === 820 && m.locationEmulated === true,
      );
      viewer.send({ t: "takeover" });
      await viewer.next((m) => m.t === "state" && m.control === "user");
      viewer.send({ t: "viewport", profile: "desktop" });
      await viewer.next((m) => m.t === "state" && m.viewport.width === 1280);
      viewer.send({ t: "handback" });
      await viewer.next(
        (m) =>
          m.t === "state" &&
          m.control === "agent" &&
          m.viewport.width === 820 &&
          m.restoredViewport === true,
      );
    } finally {
      await viewer.close();
    }
    await d.stop();
    d = await startTestDaemon({ stateDir });
    expect(await send({ op: "snapshot" })).toMatchObject({
      ok: true,
      page: { viewport: { width: 820, height: 1180 } },
    });
    expect(await send({ op: "permissions", action: "list" })).toMatchObject({
      ok: true,
      text: expect.stringContaining("Location emulated at 3, 4"),
    });
  } finally {
    await d?.stop();
    if (stateDir !== undefined) removeDir(stateDir);
  }
});

it("times out a pending browser script and leaves the tab usable", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  expect(
    await run({ op: "evaluate", expression: "new Promise(() => {})", timeoutMs: 1000 }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("script timed out") });
  expect(await run({ op: "evaluate", expression: "document.title" })).toMatchObject({
    ok: true,
    text: expect.stringContaining('"Site fixture"'),
  });
});

it("returns a description for a DOM object and clips long script results", async () => {
  await run({ op: "navigate", url: `${fixture.url}/site` });
  expect(await run({ op: "evaluate", expression: "document.querySelector('h1')" })).toMatchObject({
    ok: true,
    text: expect.stringContaining("[object HTMLHeadingElement]"),
  });
  const large = await run({ op: "evaluate", expression: "'🙂'.repeat(30000)" });
  if (!large.ok) throw new Error(large.message);
  expect(large.text).toContain("(cut)");
  expect(large.text?.length).toBeLessThanOrEqual(20_000);
});

it("accepts bracketed IPv6 loopback without accepting a loopback lookalike", () => {
  expect(loopbackGrantHostOf(parseOrigin("http://[::1]:4040")?.hostname ?? "")).toBe("[::1]");
  expect(loopbackGrantHostOf(parseOrigin("http://[::ffff:127.0.0.1]")?.hostname ?? "")).toBe(
    "127.0.0.1",
  );
  expect(
    loopbackGrantHostOf(parseOrigin("http://localhost.remote.test")?.hostname ?? ""),
  ).toBeUndefined();
});

it("refuses developer tools while the active tab is waiting for HTTP sign-in", async () => {
  const scope = conv("devtools-auth");
  const nav = await run({ op: "navigate", url: `${fixture.url}/auth` }, scope);
  if (!nav.ok || nav.dialog === undefined) throw new Error(JSON.stringify(nav));
  try {
    expect(await run({ op: "console" }, scope)).toMatchObject({ ok: false, error: "dialog_open" });
    expect(await run({ op: "evaluate", expression: "document.title" }, scope)).toMatchObject({
      ok: false,
      error: "dialog_open",
    });
  } finally {
    await run(
      { op: "dialog", action: "dismiss", dialogId: nav.dialog.id, message: nav.dialog.message },
      scope,
    );
  }
});

it("refuses remote evaluation when a navigation replaces the approved document while resolving a ref", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const initial = `${foreign}/site?pending-ref`;
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url: initial }, scope)).toMatchObject({ ok: true });
  const page = chromium.pages().find((p) => p.url() === initial);
  if (page === undefined) throw new Error("The fixture page did not open.");
  const expression = "el.textContent = 'Unexpected change'";
  const ref = "e1";
  const siteAccess = approve({
    action: "evaluate",
    origin: foreign,
    detail: `Element ref "e1"\n${expression}`,
  });
  await expect(
    evaluateSite(
      chromium,
      page,
      { ...scope, op: "evaluate", expression, ref, siteAccess },
      async () => {
        await page.goto(`${foreign}/site?new-document`);
        return page.locator("h1");
      },
    ),
  ).rejects.toThrow("The page moved");
  expect(await page.locator("h1").textContent()).toBe("Site fixture");
});

it("bounds a script challenge without cutting its exact approval detail", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url: `${foreign}/site` }, scope)).toMatchObject({ ok: true });
  const expression = `1 //${" x".repeat(9998)}`;
  expect(expression.length).toBe(20_000);
  const challenge = await run({ op: "evaluate", expression }, scope);
  expect(challenge).toMatchObject({ ok: false, error: "site_access" });
  if (challenge.ok || challenge.siteAccess === undefined)
    throw new Error("Missing site challenge.");
  expect(challenge.siteAccess.detail).toBe(expression);
  for (const invalid of [
    { expression: "" },
    { expression: `${expression}x` },
    { expression, ref: "e1" },
  ]) {
    const reply = await run({ op: "evaluate", ...invalid }, scope);
    expect(reply).toMatchObject({ ok: false });
    expect(reply).not.toHaveProperty("siteAccess");
  }
});

it("refuses a remembered approval that expires while resolving an element ref", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const url = `${foreign}/site?expiry-ref`;
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url }, scope)).toMatchObject({ ok: true });
  const page = chromium.pages().find((p) => p.url() === url);
  if (!page) throw new Error("The fixture page did not open.");
  const expiry = Date.now() + 10_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1);
  try {
    await expect(
      evaluateSite(
        chromium,
        page,
        {
          ...scope,
          op: "evaluate",
          ref: "e1",
          expression: "el.textContent = 'unexpected marker'",
          siteGrants: [
            { action: "evaluate", origin: foreign, expiresAt: new Date(expiry).toISOString() },
          ],
        },
        async () => {
          clock.mockReturnValue(expiry);
          return page.locator("h1");
        },
      ),
    ).rejects.toThrow(/approval expired/i);
    expect(await page.locator("h1").textContent()).toBe("Site fixture");
  } finally {
    clock.mockRestore();
  }
});

it("withholds an evaluation result that comes back after approval expiry", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const url = `${foreign}/site?expiry-result`;
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url }, scope)).toMatchObject({ ok: true });
  const page = chromium.pages().find((p) => p.url() === url);
  if (!page) throw new Error("The fixture page did not open.");
  const expiry = Date.now() + 10_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1);
  try {
    const request = rawRequest(daemon.socketPath, {
      ...scope,
      op: "evaluate",
      expression:
        "new Promise(resolve => { globalThis.fixtureComplete = () => resolve('synthetic result'); })",
      siteGrants: [
        { action: "evaluate", origin: foreign, expiresAt: new Date(expiry).toISOString() },
      ],
    });
    await page.waitForFunction("typeof globalThis.fixtureComplete === 'function'");
    clock.mockReturnValue(expiry);
    await page.evaluate("globalThis.fixtureComplete()");
    const reply = await request;
    expect(reply).toMatchObject({
      ok: false,
      error: "site_access",
      message: expect.stringMatching(/approval expired/i),
    });
    expect(JSON.stringify(reply)).not.toContain("synthetic result");
    expect(reply).not.toHaveProperty("siteAccess");
  } finally {
    clock.mockRestore();
  }
});

it("stops a cookie clear when its grant expires while looking up the cookies", async () => {
  const foreign = fixture.url.replace("127.0.0.1", "remote.test");
  const scope = conv("site-access");
  expect(await run({ op: "navigate", url: `${foreign}/site?expiry-cookies` }, scope)).toMatchObject(
    { ok: true },
  );
  const expiry = Date.now() + 10_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1);
  const cookies = chromium.cookies.bind(chromium);
  const lookup = vi.spyOn(chromium, "cookies").mockImplementation(async (urls) => {
    const entries = await cookies(urls);
    clock.mockReturnValue(expiry);
    return entries;
  });
  try {
    const reply = await rawRequest(daemon.socketPath, {
      ...scope,
      op: "storage",
      action: "clear",
      name: "visible",
      kinds: ["cookies"],
      siteGrants: [
        { action: "storage-clear", origin: foreign, expiresAt: new Date(expiry).toISOString() },
      ],
    });
    expect(reply).toMatchObject({
      ok: false,
      error: "site_access",
      message: expect.stringMatching(/approval expired/i),
    });
    expect(reply).not.toHaveProperty("siteAccess");
    expect(await cookies(foreign)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "visible" })]),
    );
  } finally {
    lookup.mockRestore();
    clock.mockRestore();
  }
});

it("rejects malformed loopback port updates before changing the daemon grants", async () => {
  const update = (loopbackPorts: unknown) =>
    rawRequest(daemon.socketPath, { ...conv("ports"), op: "loopback_ports", loopbackPorts });
  for (const invalid of [
    null,
    "80",
    ["80"],
    [0],
    [-1],
    [65536],
    [1.5],
    [80, 80],
    Array.from({ length: 33 }, (_, i) => i + 1),
  ])
    expect(await update(invalid)).toMatchObject({
      ok: false,
      message: expect.stringContaining("loopbackPorts"),
    });
  expect(await update([65535, 1])).toMatchObject({ ok: true });
});
