import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { ServiceNetworkBinding, ServiceNetworkRoute } from "@capybara-hq/plugin-sdk";
import { encodeConversationDeleted } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { PrivateContexts } from "../../daemon/private-contexts.js";
import {
  conv,
  exchange,
  openViewer,
  rawRequest,
  removeDir,
  startTestDaemon,
  TEST_ENV,
} from "./helpers.js";

// These loopback proxies never forward. Each one authenticates its own Chromium and
// serves a different synthetic private origin, plus one common login origin.
async function proxy(name: string, allowed?: string) {
  const password = randomUUID();
  const auth = `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`;
  const seen: string[] = [];
  const server = createServer((req, res) => {
    if (allowed && req.headers["proxy-authorization"] !== auth) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="device"' }).end();
      return;
    }
    const host = req.headers.host;
    seen.push(host ?? "");
    if (host !== "public.test" && host !== allowed) {
      res.writeHead(403).end("<title>denied</title>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(`<title>${name}:${req.headers.cookie ?? "guest"}</title>
  <input style="position:absolute;left:0;top:0;width:150px;height:40px">
  <button style="position:absolute;left:0;top:60px;width:150px;height:40px" onclick="document.cookie='login='+document.querySelector('input').value;document.title='signed in'">login</button>`);
  });
  server.on("connect", (_, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no proxy");
  return {
    seen,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
    config: { server: `http://127.0.0.1:${addr.port}`, username: name, password },
  };
}
const a = { conversationId: "a", scopeId: randomUUID() };
const b = { conversationId: "b", scopeId: randomUUID() };
const service = "browser.browser",
  epoch = "enrollment";
const control = (revision: number, scopes: ServiceNetworkBinding[]) => ({
  kind: "network",
  service,
  epoch,
  revision,
  expiresAt: Date.now() + 55000,
  scopes,
});

it("keeps both live conversations, the shared profile, their viewers and replacement credentials separate", async () => {
  const A = await proxy("A", "10.77.0.2:8080"),
    B = await proxy("B", "10.77.0.3:8080"),
    shared = await proxy("shared");
  const d = await startTestDaemon({ env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server } });
  const path = d.socketPath;
  const bindings = [
    { ...a, proxy: A.config },
    { ...b, proxy: B.config },
  ];
  const sync = (msg: ReturnType<typeof control>) => exchange(path, msg);
  const call = (
    route: ServiceNetworkRoute | undefined,
    op: object,
    c = route?.conversationId ?? "shared",
  ) => rawRequest(path, { ...conv(c, "a"), ...op }, { kind: "request", route });
  const nav = (url: string) => ({ op: "navigate", url });
  const login = nav("http://public.test/");
  const target = nav("http://10.77.0.2:8080/");
  const viewer = (c: string) => openViewer(path, { maxWidth: 640, maxHeight: 900 }, conv(c, "a"));
  try {
    const initial = control(1, bindings);
    await expect(sync({ ...initial, service: "wrong.browser" })).rejects.toThrow();
    await expect(call(undefined, initial)).resolves.toMatchObject({ ok: false });
    const sharedViewer = await viewer("a");
    await sharedViewer.next((m) => m.t === "state");
    await expect(sync(initial)).resolves.toEqual({ service, epoch, revision: 1 });
    await sharedViewer.closed;
    await expect(sync(initial)).resolves.toEqual({ service, epoch, revision: 1 });
    await expect(sync({ ...initial, scopes: [] })).rejects.toThrow();
    const first = await call(a, target);
    expect(first).toMatchObject({ ok: true, page: { title: "A:guest" } });
    if (!first.ok || !first.page) throw new Error("no private tab");
    const tabId = first.page.tabId;
    await expect(call(b, nav("http://10.77.0.3:8080/"))).resolves.toMatchObject({
      page: { title: "B:guest" },
    });
    for (const route of [b, undefined]) {
      await expect(call(route, target)).resolves.toMatchObject({ ok: false, error: "blocked" });
      await expect(call(route, { op: "tabs", action: "adopt", tabId })).resolves.toMatchObject({
        ok: false,
      });
      expect(JSON.stringify(await call(route, { op: "tabs", action: "list" }))).not.toContain(
        tabId,
      );
    }
    expect(B.seen).toContain("10.77.0.2:8080");
    expect(A.seen).not.toContain("10.77.0.3:8080");
    await expect(call(undefined, target, "a")).resolves.toMatchObject({ ok: false });
    await expect(call(b, target, "a")).resolves.toMatchObject({ ok: false });
    await expect(call(undefined, { ...target, route: a })).resolves.toMatchObject({ ok: false });
    await expect(call(a, nav("http://169.254.169.254/"))).resolves.toMatchObject({
      ok: false,
      error: "blocked",
    });
    await call(a, login);
    await expect(call(a, { op: "type_at", x: 25, y: 20, text: "alice" })).resolves.toMatchObject({
      ok: true,
    });
    await expect(call(a, { op: "click_at", x: 25, y: 80 })).resolves.toMatchObject({ ok: true });
    const override = await viewer("b");
    override.send({ t: "takeover", scopeId: a.scopeId } as never);
    await override.closed;
    const v = await viewer("a");
    await v.next((m) => m.t === "state" && m.shown === tabId);
    v.send({ t: "takeover" });
    await v.next((m) => m.t === "state" && m.control === "user");
    await expect(call(a, login)).resolves.toMatchObject({ error: "taken_over" });
    v.send({ t: "handback" });
    await v.after((m) => m.t === "state" && m.control === "agent");
    const vb = await viewer("b");
    await vb.next((m) => m.t === "state");
    vb.send({ t: "show", tabId });
    vb.send({ t: "tab", action: "adopt", tabId });
    await sync(control(2, bindings));
    await expect(call(a, login)).resolves.toMatchObject({
      page: { tabId, title: "A:login=alice" },
    });
    await expect(call(b, login)).resolves.toMatchObject({ page: { title: "B:guest" } });
    await expect(call(undefined, login)).resolves.toMatchObject({
      page: { title: "shared:guest" },
    });
    expect(vb.messages.some((m) => m.t === "state" && m.shown === tabId)).toBe(false);
    await expect(sync(initial)).rejects.toThrow();
    await sync(
      control(3, [
        { ...a, proxy: { ...A.config, password: randomUUID() } },
        { ...b, proxy: B.config },
      ]),
    );
    await v.closed;
    await expect(call(a, { op: "tabs", action: "switch", tabId })).resolves.toMatchObject({
      ok: false,
    });
    const deleted = JSON.parse(new TextDecoder().decode(encodeConversationDeleted("b")));
    await expect(rawRequest(path, deleted)).resolves.toEqual({ ok: true, closed: 1 });
    await vb.closed;
    await expect(call(b, login)).resolves.toMatchObject({ ok: false });
    await expect(sync(control(4, bindings))).rejects.toThrow();
    await sync(control(4, []));
    await expect(call(a, target)).resolves.toMatchObject({ ok: false });
    await expect(call(undefined, target, "a")).resolves.toMatchObject({
      ok: false,
      error: "blocked",
    });
  } finally {
    await d.stop();
    removeDir(d.stateDir);
    A.close();
    B.close();
    shared.close();
  }
}, 60000);

it("fences expiry, delayed teardown, enrollment changes and replay without reopening a lost scope", async () => {
  let now = Date.now();
  let tick = () => {};
  let finish!: () => void;
  const held = new Promise<void>((r) => {
    finish = r;
  });
  let closed = 0;
  const contexts = new PrivateContexts(
    {
      now: () => now,
      schedule: (fn) => {
        tick = fn;
      },
      cancel: () => {},
    },
    (binding) => ({
      binding,
      async close() {
        closed++;
        await held;
      },
    }),
    () => {},
  );
  const binding = {
    ...a,
    proxy: { server: "http://127.0.0.1:1234", username: "a", password: randomUUID() },
  };
  const first = { ...control(1, [binding]), kind: "network" as const, expiresAt: now + 5000 };
  await contexts.apply(first);
  const original = contexts.get("a");
  await expect(contexts.apply({ ...first, expiresAt: now + 5001 })).rejects.toThrow();
  await contexts.apply({ ...first, revision: 2 });
  expect(contexts.get("a")).toBe(original);
  const changed = contexts.apply({
    ...first,
    revision: 3,
    scopes: [{ ...binding, scopeId: randomUUID() }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(closed).toBe(1);
  expect(() => contexts.get("a")).toThrow();
  finish();
  await changed;
  expect(contexts.get("a")).not.toBe(original);
  await contexts.apply({ ...first, epoch: "other" });
  expect(closed).toBe(2);
  now += 5000;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  expect(closed).toBe(3);
  expect(contexts.get("a")).toBeUndefined();
  now -= 5000;
  await expect(contexts.apply({ ...first, epoch: "other" })).rejects.toThrow();
  await contexts.apply({ ...first, epoch: "other", revision: 2 });
  await contexts.close();
  expect(closed).toBe(4);
});
