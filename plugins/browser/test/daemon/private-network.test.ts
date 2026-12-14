import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { ServiceNetworkBinding, ServiceNetworkRoute } from "@capybara-hq/plugin-sdk";
import { encodeConversationDeleted } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { launchChromium } from "../../daemon/chromium.js";
import { PrivateContexts } from "../../daemon/private-contexts.js";
import {
  conv,
  exchange,
  openViewer,
  rawRequest,
  removeDir,
  ShiftClock,
  startTestDaemon,
  TEST_ENV,
} from "./helpers.js";

// These loopback proxies never forward. Each one authenticates its own Chromium and
// serves a different synthetic private origin, plus one common login origin.
async function proxy(name: string, allowed?: string) {
  const password = randomUUID();
  const auth = `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`;
  const seen: string[] = [];
  let arrived!: (resume: () => void) => void;
  const held = new Promise<() => void>((r) => {
    arrived = r;
  });
  const server = createServer((req, res) => {
    if (allowed && req.headers["proxy-authorization"] !== auth) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="device"' }).end();
      return;
    }
    const host = req.headers.host;
    seen.push(host ?? "");
    if (host !== "public.test" && host !== "localhost:8808" && host !== allowed) {
      res.writeHead(403).end("<title>denied</title>");
      return;
    }
    if (req.url?.endsWith("/held")) {
      arrived(() => res.end("<title>finished</title>"));
      return;
    }
    if (req.url?.endsWith("/download")) {
      res
        .writeHead(200, { "Content-Disposition": 'attachment; filename="private.txt"' })
        .end("private");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(`<title>${name === "scope-secret" ? "private" : name}:${req.headers.cookie ?? "guest"}</title>
  <button style="position:absolute;left:0;top:120px;width:150px;height:40px" onclick="window.open('/popup')">popup</button>
  <a href="/download" style="position:absolute;left:0;top:180px;width:150px;height:40px">download</a>
  <input style="position:absolute;left:0;top:0;width:150px;height:40px">
  <button style="position:absolute;left:0;top:60px;width:150px;height:40px" onclick="document.cookie='login='+document.querySelector('input').value;document.title='signed in'">login</button>`);
  });
  server.on("connect", (_, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no proxy");
  return {
    seen,
    held,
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
const idleMs = 30 * 60_000;
const control = (
  revision: number,
  scopes: (Omit<ServiceNetworkBinding, "idleExpiresAt"> & { idleExpiresAt?: number })[],
) => ({
  kind: "network",
  service,
  epoch,
  revision,
  expiresAt: Date.now() + 55000,
  scopes: scopes.map((binding) => ({ idleExpiresAt: Date.now() + idleMs, ...binding })),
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
  const viewer = (c: string, browserScopeId: string | null) =>
    openViewer(path, { maxWidth: 640, maxHeight: 900 }, { ...conv(c, "a"), browserScopeId });
  try {
    const initial = control(1, bindings);
    await expect(sync({ ...initial, service: "wrong.browser" })).rejects.toThrow();
    await expect(call(undefined, initial)).resolves.toMatchObject({ ok: false });
    const sharedViewer = await viewer("a", null);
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
    const override = await viewer("b", b.scopeId);
    override.send({ t: "takeover", scopeId: a.scopeId } as never);
    await override.closed;
    const v = await viewer("a", a.scopeId);
    await v.next((m) => m.t === "state" && m.shown === tabId);
    v.send({ t: "takeover" });
    await v.next((m) => m.t === "state" && m.control === "user");
    await expect(call(a, login)).resolves.toMatchObject({ error: "taken_over" });
    v.send({ t: "handback" });
    await v.after((m) => m.t === "state" && m.control === "agent");
    const vb = await viewer("b", b.scopeId);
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

it("fences the first viewer frame and returns only an explicitly withdrawn scope to shared use", async () => {
  const A = await proxy("A", "10.77.0.2:8080");
  const B = await proxy("B", "10.77.0.3:8080");
  const shared = await proxy("shared");
  const clock = new ShiftClock();
  const d = await startTestDaemon({
    clock,
    env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server },
  });
  const path = d.socketPath;
  const viewer = (browserScopeId: string | null | undefined) =>
    openViewer(path, { maxWidth: 640, maxHeight: 900 }, { ...conv("a"), browserScopeId });
  const refused = async (scope: string | null | undefined) => {
    const v = await viewer(scope);
    try {
      await Promise.race([v.closed, v.next(() => true)]);
      expect(v.messages).toEqual([]);
    } finally {
      await v.close();
    }
  };
  const nav = { op: "navigate", url: "http://public.test/" };
  const routed = (route: ServiceNetworkRoute) =>
    rawRequest(path, { ...conv(route.conversationId), ...nav }, { kind: "request", route });
  const publicA = () => rawRequest(path, { ...conv("a"), ...nav });
  const Bscope = { ...b, proxy: B.config, idleExpiresAt: clock.now() + idleMs };
  const publish = (revision: number, scopes: ServiceNetworkBinding[]) =>
    exchange(path, { ...control(revision, scopes), expiresAt: clock.now() + 55000 });
  try {
    await refused(undefined);
    await refused(a.scopeId);
    await publish(1, [{ ...a, proxy: A.config, idleExpiresAt: clock.now() + idleMs }, Bscope]);
    await refused(null);
    await refused(undefined);
    await refused(b.scopeId);
    await expect(
      rawRequest(
        path,
        { ...conv("a"), ...nav, browserScopeId: a.scopeId },
        { kind: "request", route: a },
      ),
    ).resolves.toMatchObject({ ok: false });
    const forged = await viewer(a.scopeId);
    forged.send({ t: "takeover", browserScopeId: b.scopeId } as never);
    await forged.closed;
    const active = await viewer(a.scopeId);
    await active.next((m) => m.t === "state");
    const replacement = {
      ...a,
      scopeId: randomUUID(),
      proxy: { ...A.config, password: randomUUID() },
      idleExpiresAt: clock.now() + 40000,
    };
    await publish(2, [replacement, Bscope]);
    await active.closed;
    await refused(a.scopeId);
    const before = await routed(b);
    if (!before.ok || !before.page) throw new Error("missing B page");
    clock.advance(41000);
    await expect(publicA()).resolves.toMatchObject({ ok: false });
    await refused(null);
    await publish(3, [Bscope]);
    await expect(publicA()).resolves.toMatchObject({ page: { title: "shared:guest" } });
    await expect(
      routed({ conversationId: "a", scopeId: replacement.scopeId }),
    ).resolves.toMatchObject({ ok: false });
    await refused(replacement.scopeId);
    const fresh = await viewer(null);
    await fresh.next((m) => m.t === "state" && m.tabs.length === 1);
    await fresh.close();
    await expect(routed(b)).resolves.toMatchObject({
      page: { tabId: before.page.tabId, title: "B:guest" },
    });
    await expect(
      publish(4, [{ ...replacement, idleExpiresAt: clock.now() + idleMs }, Bscope]),
    ).rejects.toThrow();
  } finally {
    await d.stop();
    removeDir(d.stateDir);
    A.close();
    B.close();
    shared.close();
  }
}, 90000);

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
    scopes: [{ ...binding, idleExpiresAt: now + idleMs, scopeId: randomUUID() }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(closed).toBe(1);
  expect(contexts.get("shared")).toBeUndefined();
  expect(contexts.get("a")).not.toBe(original);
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

it("isolates a failed replacement, keeps the prior expiry and recovers on a higher revision", async () => {
  const clock = new ShiftClock();
  let reject = true;
  const made = vi.fn();
  const manager = new PrivateContexts(
    clock,
    (binding) => {
      if (reject && binding.conversationId === "b") throw new Error("failed");
      return {
        binding,
        async close() {
          made(binding.conversationId);
        },
      };
    },
    () => {},
  );
  const proxy = { server: "http://127.0.0.1:1234", username: "a", password: randomUUID() };
  const first = { ...control(1, [{ ...a, proxy }]), kind: "network" as const };
  await manager.apply(first);
  const old = manager.get("a");
  const second = {
    ...first,
    revision: 2,
    scopes: [
      ...first.scopes,
      { ...b, idleExpiresAt: clock.now() + idleMs, proxy: { ...proxy, username: "b" } },
    ],
  };
  await expect(manager.apply(second)).rejects.toThrow();
  expect(manager.get("a")).toBe(old);
  expect(manager.get("shared")).toBeUndefined();
  expect(() => manager.get("b")).toThrow();
  clock.advance(56000);
  await new Promise((resolve) => setImmediate(resolve));
  expect(made).toHaveBeenCalledWith("a");
  reject = false;
  await manager.apply({ ...second, revision: 3, expiresAt: clock.now() + 55000 });
  expect(manager.get("b")?.binding.scopeId).toBe(b.scopeId);
  await manager.close();
});

it("does not reset the monotonic idle cutoff on renewal after wall clock rollback", async () => {
  let now = Date.now();
  const close = vi.fn(async () => {});
  const manager = new PrivateContexts(
    { now: () => now, schedule: () => 0, cancel: () => {} },
    (binding) => ({ binding, close }),
    () => {},
  );
  const proxy = { server: "http://127.0.0.1:1234", username: "a", password: randomUUID() };
  const first = {
    ...control(1, [{ ...a, proxy, idleExpiresAt: now + 5000 }]),
    kind: "network" as const,
  };
  const mono = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    await manager.apply(first);
    now -= 1000;
    mono.mockReturnValue(4999);
    await manager.apply({ ...first, revision: 2 });
    expect(manager.get("a")).toBeDefined();
    mono.mockReturnValue(5000);
    expect(() => manager.get("a")).toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    mono.mockRestore();
    await manager.close();
  }
});

it("expires each binding before accepting a late touch, even if the timer has not run", async () => {
  let now = Date.now();
  const close = vi.fn(async () => {});
  const manager = new PrivateContexts(
    { now: () => now, schedule: () => 0, cancel: () => {} },
    (binding) => ({ binding, close }),
    () => {},
  );
  const proxy = { server: "http://127.0.0.1:1234", username: "a", password: randomUUID() };
  const first = { ...a, proxy, idleExpiresAt: now + 5000 };
  const other = { ...b, proxy: { ...proxy, password: randomUUID() }, idleExpiresAt: now + 20000 };
  const publish = (revision: number, binding: ServiceNetworkBinding) =>
    manager.apply({ ...control(revision, [binding, other]), kind: "network" });
  await publish(1, first);
  const original = manager.get("a");
  const kept = manager.get("b");
  now += 4000;
  const touched = { ...first, idleExpiresAt: now + 5000 };
  await publish(2, touched);
  expect(manager.get("a")).toBe(original);
  now += 5000;
  const late = { ...first, idleExpiresAt: now + 5000 };
  await expect(publish(3, late)).rejects.toThrow();
  expect(close).toHaveBeenCalledTimes(1);
  expect(() => manager.get("a")).toThrow();
  expect(manager.get("b")).toBe(kept);
  now -= 1000;
  await expect(publish(4, { ...late, scopeId: randomUUID() })).rejects.toThrow();
  const fresh = { ...late, proxy: { ...proxy, password: randomUUID() } };
  await expect(publish(5, fresh)).rejects.toThrow();
  await manager.apply({ ...control(6, [other]), kind: "network" });
  expect(manager.get("a")).toBeUndefined();
  expect(manager.get("b")).toBe(kept);
  await expect(publish(7, late)).rejects.toThrow();
  await publish(8, { ...fresh, scopeId: randomUUID() });
  expect(manager.get("a")).not.toBe(original);
  expect(manager.get("b")).toBe(kept);
  await manager.close();
});

it("returns the shared result during slow private teardown and fences revoked in-flight work", async () => {
  const priv = await proxy("private", "10.77.0.2:8080"),
    shared = await proxy("shared");
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached!: () => void;
  const closing = new Promise<void>((resolve) => {
    detached = resolve;
  });
  const d = await startTestDaemon({
    env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server },
    launch: async (plan) => {
      const ctx = await launchChromium(plan);
      if (plan.profileDir === "") {
        const close = ctx.close.bind(ctx);
        vi.spyOn(ctx, "close").mockImplementation(async () => {
          detached();
          await wait;
          await close();
        });
      }
      return ctx;
    },
  });
  try {
    await exchange(d.socketPath, control(1, [{ ...a, proxy: priv.config }]));
    const slow = (id: string) => ({ op: "navigate", url: "http://public.test/held", ...conv(id) });
    const sharedResult = rawRequest(d.socketPath, slow("shared"));
    const privateResult = rawRequest(d.socketPath, slow("a"), { kind: "request", route: a });
    const [resumeShared, resumePrivate] = await Promise.all([shared.held, priv.held]);
    const receipt = exchange(d.socketPath, control(2, []));
    await closing;
    await expect(receipt).resolves.toEqual({ service, epoch, revision: 2 });
    resumeShared();
    resumePrivate();
    await expect(sharedResult).resolves.toMatchObject({ ok: true, page: { title: "finished" } });
    await expect(privateResult).resolves.toMatchObject({ ok: false });
  } finally {
    release();
    await d.stop();
    removeDir(d.stateDir);
    priv.close();
    shared.close();
  }
}, 60000);

it("restricts loopback per tab, keeps popups private, cancels downloads and expires the open viewer", async () => {
  const priv = await proxy("scope-secret", "10.77.0.2:8080"),
    shared = await proxy("shared");
  const clock = new ShiftClock();
  const d = await startTestDaemon({
    clock,
    env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server },
  });
  const replies: unknown[] = [];
  const request = async (op: object) => {
    const reply = await rawRequest(
      d.socketPath,
      { ...conv("a"), ...op },
      { kind: "request", route: a },
    );
    replies.push(reply);
    return reply;
  };
  try {
    await exchange(d.socketPath, control(1, [{ ...a, proxy: priv.config }]));
    const local = { op: "navigate", url: "http://localhost:8808/" };
    await expect(request({ ...local, loopbackPorts: [] })).resolves.toMatchObject({ ok: false });
    await expect(request({ ...local, loopbackPorts: [8808] })).resolves.toMatchObject({ ok: true });
    await expect(request({ op: "loopback_ports", loopbackPorts: [] })).resolves.toMatchObject({
      ok: true,
    });
    await expect(request(local)).resolves.toMatchObject({ ok: false });
    await expect(
      rawRequest(d.socketPath, { ...conv("a"), op: "loopback_ports", loopbackPorts: [8808] }),
    ).resolves.toMatchObject({ ok: false });
    const open = await request({ op: "navigate", url: "http://public.test/" });
    if (!open.ok || !open.page) throw new Error("missing page");
    await request({ op: "click_at", x: 25, y: 140 });
    await vi.waitFor(
      async () =>
        expect(await request({ op: "snapshot" })).toMatchObject({
          page: { url: "http://public.test/popup" },
          tabs: { open: 2 },
        }),
      { timeout: 5000 },
    );
    const sharedTabs = await rawRequest(d.socketPath, {
      ...conv("child", "a"),
      op: "tabs",
      action: "list",
    });
    expect(JSON.stringify(sharedTabs)).not.toContain("popup");
    await request({ op: "click_at", x: 25, y: 190 });
    await vi.waitFor(
      async () => {
        await request({ op: "snapshot" });
        expect(JSON.stringify(replies)).toContain("was cancelled");
      },
      { timeout: 5000 },
    );
    const viewer = await openViewer(
      d.socketPath,
      { maxWidth: 640, maxHeight: 900 },
      { ...conv("a"), browserScopeId: a.scopeId },
    );
    await viewer.next((m) => m.t === "state" && m.tabs.length === 2);
    const visible = JSON.stringify([replies, viewer.messages.filter((m) => m.t !== "frame")]);
    for (const secret of [
      priv.config.username,
      priv.config.password,
      priv.config.server,
      a.scopeId,
    ])
      expect(visible.includes(secret)).toBe(false);
    // A passive viewer and port refresh do not outlive the idle deadline,
    // even with a valid service lease and an open page.
    await exchange(
      d.socketPath,
      control(2, [{ ...a, proxy: priv.config, idleExpiresAt: clock.now() + 20000 }]),
    );
    await request({ op: "loopback_ports", loopbackPorts: [] });
    clock.advance(21000);
    await viewer.closed;
    await expect(request({ op: "snapshot" })).resolves.toMatchObject({ ok: false });
  } finally {
    await d.stop();
    removeDir(d.stateDir);
    priv.close();
    shared.close();
  }
}, 60000);

it("keeps shared child tabs together but retires an idle private login even with a pending handoff", async () => {
  const fresh = await proxy("fresh", "10.77.0.2:8080");
  const next = { ...a, scopeId: randomUUID() };
  const priv = await proxy("private", "10.77.0.2:8080"),
    shared = await proxy("shared");
  const clock = new ShiftClock();
  const retired = vi.fn();
  const d = await startTestDaemon({
    clock,
    launch: async (plan) => {
      const ctx = await launchChromium(plan);
      if (plan.profileDir === "") ctx.on("close", retired);
      return ctx;
    },
    env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server },
  });
  const request = (op: object, route: ServiceNetworkRoute = a) =>
    rawRequest(d.socketPath, { ...conv("a", "private-parent"), ...op }, { kind: "request", route });
  let idleExpiresAt = clock.now() + idleMs;
  const refresh = (revision: number, route = a, config = priv.config) =>
    exchange(d.socketPath, {
      ...control(revision, [{ ...route, proxy: config, idleExpiresAt }]),
      expiresAt: clock.now() + 55000,
    });
  const login = { op: "navigate", url: "http://public.test/" };
  try {
    const child = await rawRequest(d.socketPath, { ...conv("child", "shared-parent"), ...login });
    if (!child.ok || !child.page) throw new Error("missing child tab");
    const childId = child.page.tabId;
    const viewer = await openViewer(
      d.socketPath,
      { maxWidth: 640, maxHeight: 900 },
      conv("shared-parent"),
    );
    await viewer.next((m) => m.t === "state" && m.tabs.some((t) => t.id === childId));
    await viewer.close();
    await refresh(1);
    const page = await request(login);
    if (!page.ok || !page.page) throw new Error("missing private page");
    const id = page.page.tabId;
    await request({ op: "type_at", x: 25, y: 20, text: "alice" });
    await request({ op: "click_at", x: 25, y: 80 });
    await expect(request(login)).resolves.toMatchObject({
      page: { tabId: id, title: "private:login=alice" },
    });
    await expect(
      request({ op: "handoff_notice", callId: "park", message: "Sign in" }),
    ).resolves.toMatchObject({ ok: true });
    idleExpiresAt = clock.now() + idleMs;
    await refresh(2);
    await expect(
      request({ ...login, idleExpiresAt: Number.MAX_SAFE_INTEGER }),
    ).resolves.toMatchObject({ ok: false });
    // No viewer. The pending handoff must not extend the private login.
    for (let i = 3; i <= 46; i++) {
      clock.advance(40_000);
      await refresh(i);
    }
    expect(retired).not.toHaveBeenCalled();
    clock.advance(41_000);
    await vi.waitFor(() => expect(retired).toHaveBeenCalledTimes(1), { timeout: 15000 });
    await expect(request(login)).resolves.toMatchObject({ ok: false });
    await expect(rawRequest(d.socketPath, { ...conv("a"), ...login })).resolves.toMatchObject({
      ok: false,
    });
    const stale = await openViewer(
      d.socketPath,
      { maxWidth: 640, maxHeight: 900 },
      { ...conv("a"), browserScopeId: a.scopeId },
    );
    await stale.closed;
    expect(stale.messages).toEqual([]);
    idleExpiresAt = clock.now() + idleMs;
    await expect(refresh(47)).rejects.toThrow();
    await refresh(48, next, fresh.config);
    await expect(request(login)).resolves.toMatchObject({ ok: false });
    const after = await request(login, next);
    expect(after).toMatchObject({ page: { title: "fresh:guest" } });
    if (after.ok) expect(after.page?.tabId).not.toBe(id);
  } finally {
    await d.stop();
    removeDir(d.stateDir);
    fresh.close();
    priv.close();
    shared.close();
  }
}, 90000);

it("hides pre-approval and private tabs from another panel and starts that owner conversation signed out", async () => {
  const host = "10.77.0.2:8080";
  const A = await proxy("A", host),
    B = await proxy("B", host),
    shared = await proxy("shared");
  const d = await startTestDaemon({ env: { ...TEST_ENV, HTTPS_PROXY: shared.config.server } });
  const path = d.socketPath;
  const call = (c: string, op: object, route?: ServiceNetworkRoute) =>
    rawRequest(path, { ...conv(c), ...op }, { kind: "request", route });
  const nav = { op: "navigate", url: `http://${host}/` };
  const viewer = (id: string, browserScopeId: string | null) =>
    openViewer(path, { maxWidth: 640, maxHeight: 900 }, { ...conv(id), browserScopeId });
  try {
    // The first navigation leaves a blocked page in the shared Chromium.
    const start = await call("a", { op: "navigate", url: "http://public.test/" });
    if (!start.ok || !start.page) throw new Error("missing initial page");
    const old = start.page.tabId;
    await expect(call("a", nav)).resolves.toMatchObject({ ok: false, error: "blocked" });
    const first = { ...a, proxy: A.config };
    await exchange(path, control(1, [first]));
    const page = await call("a", nav, a);
    if (!page.ok || !page.page) throw new Error("missing private page");
    const id = page.page.tabId;
    expect(id).not.toBe(old);
    await call("a", { op: "type_at", x: 25, y: 20, text: "alice" }, a);
    await call("a", { op: "click_at", x: 25, y: 80 }, a);
    await expect(call("a", nav, a)).resolves.toMatchObject({
      page: { tabId: id, title: "A:login=alice" },
    });
    const v = await viewer("b", null);
    expect(await v.next((m) => m.t === "state")).toMatchObject({ otherTabs: [] });
    for (const tabId of [old, id]) {
      v.send({ t: "tab", action: "adopt", tabId });
      await expect(call("b", { op: "tabs", action: "adopt", tabId })).resolves.toMatchObject({
        ok: false,
      });
      expect(JSON.stringify(await call("b", { op: "tabs", action: "list" }))).not.toContain(tabId);
    }
    await exchange(path, control(2, [first, { ...b, proxy: B.config }]));
    await v.closed;
    const vb = await viewer("b", b.scopeId);
    expect(await vb.next((m) => m.t === "state")).toMatchObject({ otherTabs: [] });
    vb.send({ t: "tab", action: "adopt", tabId: id });
    await expect(call("b", nav, b)).resolves.toMatchObject({ page: { title: "B:guest" } });
    await expect(call("a", nav, a)).resolves.toMatchObject({
      page: { tabId: id, title: "A:login=alice" },
    });
    expect(vb.messages.some((m) => m.t === "state" && m.shown === id)).toBe(false);
  } finally {
    await d.stop();
    removeDir(d.stateDir);
    A.close();
    B.close();
    shared.close();
  }
});
