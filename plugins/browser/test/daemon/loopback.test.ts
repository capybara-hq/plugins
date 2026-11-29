import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalHost, loopbackGrantHostOf } from "../../daemon/loopback.js";
import type { RequestConversation } from "../../daemon/protocol.js";
import {
  conv,
  openViewer,
  removeDir,
  request,
  startFixtureServer,
  startTestDaemon,
  type TestDaemon,
} from "./helpers.js";

/**
 * An egress proxy like a device's sandbox proxy, with credentials (as on a device, so Playwright
 * proxies loopback too): forwards a loopback port in `open` (the ports the device applied),
 * refuses every other loopback port as the device's proxy does ("address is loopback" for a
 * CONNECT, a 403 for a plain request), matching hosts after canonicalization as the device's proxy
 * does (`localhost.` is localhost), sends a plain request for a host in `sites` to that local port
 * (a page that is not on loopback), forwards everything else.
 */
async function startLoopbackProxy(
  open: Set<number>,
  sites: Map<string, number> = new Map(),
  /** Closed local ports whose plain requests the proxy drops (a net error, as some builds see). */
  drop: Set<number> = new Set(),
): Promise<{ url: string; server: Server }> {
  const closed = (host: string, port: number) =>
    loopbackGrantHostOf(host) !== undefined && !open.has(port);
  const server = createServer((req, res) => {
    if (req.headers["proxy-authorization"] === undefined) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="t"' }).end();
      return;
    }
    const url = new URL(req.url ?? "");
    if (closed(url.hostname, Number(url.port || 80)) && drop.has(Number(url.port || 80))) {
      req.socket.destroy();
      return;
    }
    if (closed(url.hostname, Number(url.port || 80))) {
      res.writeHead(403, "address is loopback", { connection: "close" }).end();
      return;
    }
    const site = sites.get(url.hostname);
    const up = httpRequest(
      {
        host: site === undefined ? url.hostname : "127.0.0.1",
        port: site ?? url.port,
        path: url.pathname + url.search,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", () => res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway"));
    req.pipe(up);
  });
  server.on("connect", (req, sock) => {
    if (req.headers["proxy-authorization"] === undefined) {
      sock.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="t"\r\n\r\n',
      );
      return;
    }
    const target = req.url ?? "";
    const at = target.lastIndexOf(":");
    const host = target.slice(0, at);
    const port = Number(target.slice(at + 1));
    if (closed(host, port)) {
      sock.end("HTTP/1.1 403 address is loopback\r\nConnection: close\r\n\r\n");
      return;
    }
    const up = connect(port, host.replace(/^\[|\]$/g, ""), () =>
      sock.write("HTTP/1.1 200 OK\r\n\r\n"),
    );
    up.pipe(sock).pipe(up);
    up.on("error", () => sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    sock.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no address");
  return { url: `http://user:secret@127.0.0.1:${addr.port}`, server };
}

const portOf = (url: string) => Number(new URL(url).port);
const holding = (of: RequestConversation, ports: number[]): RequestConversation => ({
  ...of,
  loopbackPorts: ports,
});

const open = new Set<number>();
let proxy: Awaited<ReturnType<typeof startLoopbackProxy>>;
let app: Awaited<ReturnType<typeof startFixtureServer>>;
let other: Awaited<ReturnType<typeof startFixtureServer>>;
let third: Awaited<ReturnType<typeof startFixtureServer>>;
let site: Awaited<ReturnType<typeof startFixtureServer>>;
/** A closed local port whose plain requests the proxy drops. */
let dropped: Awaited<ReturnType<typeof startFixtureServer>>;
const drop = new Set<number>();
/** A page on loopback (its port open) that frames a remote page. */
let framing: Awaited<ReturnType<typeof startFixtureServer>>;
const sites = new Map<string, number>();
let d: TestDaemon;

beforeAll(async () => {
  app = await startFixtureServer({ "/": "<!doctype html><title>App</title><p>local app</p>" });
  other = await startFixtureServer({ "/a.js": "1" });
  third = await startFixtureServer({ "/b.js": "2" });
  open.add(portOf(app.url));
  site = await startFixtureServer({
    "/": `<!doctype html><title>Site</title><script src="${other.url}/a.js"></script>`,
    "/popup": `<!doctype html><title>Popup</title><script>window.open(${JSON.stringify(`${other.url}/a.js`)})</script>`,
    "/r": (_req, res) => void res.writeHead(302, { location: `${other.url}/a.js` }).end(),
    "/r2": (_req, res) => void res.writeHead(302, { location: `${dropped.url}/x` }).end(),
    "/loc": `<!doctype html><title>Loc</title><script>location = ${JSON.stringify(`${other.url}/a.js`)}</script>`,
    "/meta": `<!doctype html><title>Meta</title><meta http-equiv="refresh" content="0;url=${other.url}/a.js">`,
    "/form": `<!doctype html><title>Form</title><form action="${other.url}/a.js" method="get"></form><script>document.forms[0].submit()</script>`,
    "/subframe": `<!doctype html><title>Sub</title><iframe src="${other.url}/a.js"></iframe>`,
    "/inner": `<!doctype html><title>Inner</title><script src="${third.url}/b.js"></script>`,
    "/todata": `<!doctype html><title>ToData</title><script>location = "data:text/html,<script src='${third.url}/b.js'></scr" + "ipt>"</script>`,
  });
  framing = await startFixtureServer({
    "/": `<!doctype html><title>Framing</title><iframe src="http://site.test/inner"></iframe>`,
    "/data": `<!doctype html><title>FramingData</title><iframe src="http://site.test/todata"></iframe>`,
  });
  open.add(portOf(framing.url));
  sites.set("site.test", portOf(site.url));
  dropped = await startFixtureServer({ "/x": "dropped" });
  drop.add(portOf(dropped.url));
  proxy = await startLoopbackProxy(open, sites, drop);
  d = await startTestDaemon({ env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url } });
});

afterAll(async () => {
  await d?.stop();
  proxy?.server.closeAllConnections();
  proxy?.server.close();
  await app?.close();
  await other?.close();
  await third?.close();
  await site?.close();
  await dropped?.close();
  await framing?.close();
  if (d) removeDir(d.stateDir);
});

describe("browser daemon loopback ports", () => {
  it("gates a local dev page, preserves in-memory state through a hot update, and reports a stopped listener", async () => {
    let updates: ServerResponse | undefined;
    let headingSource = "export default 'Original heading';";
    const dev = await startFixtureServer({
      "/": `<!doctype html><title>Dev app</title><h1></h1>
<button>Count 0</button><script type="module">
  let count = 0;
  const button = document.querySelector("button");
  button.onclick = () => { button.textContent = "Count " + ++count; };
  async function loadHeading(version) {
    const heading = await import("/heading.js?v=" + version);
    document.querySelector("h1").textContent = heading.default;
  }
  await loadHeading(0);
  new EventSource("/updates").onmessage = (event) => { void loadHeading(event.data); };
</script>`,
      "/heading.js": (_req, res) =>
        void res.writeHead(200, { "content-type": "text/javascript" }).end(headingSource),
      "/updates": (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        updates = res;
      },
      "/app-error": (_req, res) =>
        void res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway"),
    });
    const A = conv("lb-dev-cycle");
    const port = portOf(dev.url);
    const url = `${dev.url}/`;
    // This file's shared daemon reaches its global tab cap in the remaining tests.
    const daemon = await startTestDaemon({
      env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url },
    });
    const v = await openViewer(daemon.socketPath, { maxWidth: 480, maxHeight: 300 }, A);
    const run = (action: Parameters<typeof request>[1], ports: number[] = [port]) =>
      request(daemon.socketPath, action, holding(A, ports));
    try {
      expect(await run({ op: "navigate", url }, [])).toMatchObject({
        ok: false,
        error: "blocked",
        blockedHosts: [{ port, class: "loopback" }],
      });
      open.add(port);
      expect(await run({ op: "navigate", url })).toMatchObject({ ok: true });
      const snap = await run({ op: "snapshot" });
      if (!snap.ok) throw new Error(snap.message);
      const ref = snap.text?.match(/button "Count 0" \[ref=([^\]]+)\]/)?.[1];
      if (ref === undefined) throw new Error("The dev page's button has no ref.");
      expect(await run({ op: "click", ref })).toMatchObject({ ok: true });
      headingSource = "export default 'Updated heading';";
      const stream = await vi.waitFor(() => {
        if (updates === undefined) throw new Error("The dev page has not subscribed to updates.");
        return updates;
      });
      stream.write("data: 1\n\n");
      expect(await run({ op: "wait", text: "Updated heading", timeoutMs: 4000 })).toMatchObject({
        ok: true,
      });
      expect(await run({ op: "snapshot" })).toMatchObject({
        ok: true,
        text: expect.stringContaining('button "Count 1"'),
      });

      const appError = `${dev.url}/app-error`;
      await run({ op: "navigate", url: appError });
      await vi.waitFor(() => {
        expect(v.messages.filter((m) => m.t === "state").at(-1)?.tabs).toEqual(
          expect.arrayContaining([expect.objectContaining({ url: appError })]),
        );
      });
      expect(v.messages.filter((m) => m.t === "state").at(-1)?.tabs).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ unreachableLocalPort: port })]),
      );

      expect(await run({ op: "navigate", url })).toMatchObject({ ok: true });
      await dev.close();
      await run({ op: "navigate", action: "reload" });
      await vi.waitFor(() => {
        expect(v.messages.filter((m) => m.t === "state").at(-1)?.tabs).toEqual(
          expect.arrayContaining([expect.objectContaining({ url, unreachableLocalPort: port })]),
        );
      });
      await run({ op: "navigate", url: "about:blank" });
      await vi.waitFor(() => {
        const tabs = v.messages.filter((m) => m.t === "state").at(-1)?.tabs;
        expect(tabs?.find((tab) => tab.active)).toMatchObject({ url: "about:blank" });
        expect(tabs?.find((tab) => tab.active)?.unreachableLocalPort).toBeUndefined();
      });
    } finally {
      await v.close();
      await daemon.stop();
      removeDir(daemon.stateDir);
      open.delete(port);
      await dev.close();
    }
  });

  it("reports the port and the loopback class", async () => {
    // the root holds the port, the device has not applied it yet: the proxy refuses it
    const A = conv("lb-proxy");
    const port = portOf(other.url);
    const r = await request(
      d.socketPath,
      { op: "navigate", url: `${other.url}/a.js` },
      holding(A, [port]),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "127.0.0.1", port, layer: "address", class: "loopback" }],
    });
    expect(r.ok ? "" : r.message).toBe(
      `127.0.0.1:${port} is a local port on the device, which the browser reaches only after the port is approved for this conversation.`,
    );
  });

  it("keys two ports of one host apart", async () => {
    const page = await startFixtureServer({
      "/": `<!doctype html><title>Two</title>
<script src="${other.url}/a.js"></script><script src="${third.url}/b.js"></script>`,
    });
    open.add(portOf(page.url));
    try {
      const A = conv("lb-two");
      const r = await request(
        d.socketPath,
        { op: "navigate", url: `${page.url}/` },
        holding(A, [portOf(page.url)]),
      );
      expect(r.ok).toBe(true);
      expect(r.blockedHosts).toEqual(
        expect.arrayContaining([
          { host: "127.0.0.1", port: portOf(other.url), layer: "address", class: "loopback" },
          { host: "127.0.0.1", port: portOf(third.url), layer: "address", class: "loopback" },
        ]),
      );
      expect(r.blockedHosts).toHaveLength(2);
    } finally {
      open.delete(portOf(page.url));
      await page.close();
    }
  });

  it("emits a loopback blocked event for the panel", async () => {
    const A = conv("lb-viewer");
    const v = await openViewer(d.socketPath, { maxWidth: 480, maxHeight: 300 }, A);
    await v.next((m) => m.t === "state");
    const blocked = v.after((m) => m.t === "blocked");
    await request(d.socketPath, { op: "navigate", url: `${app.url}/` }, holding(A, []));
    expect(await blocked).toEqual({
      t: "blocked",
      host: "127.0.0.1",
      url: `${app.url}/`,
      port: portOf(app.url),
      kind: "loopback",
    });
    await v.close();
  });

  it("notifies only the granted conversation tree when a browser call carries a new port", async () => {
    const root = conv("lb-granted-viewer");
    const child = conv("lb-granted-child", root.rootConversationId);
    const viewer = await openViewer(d.socketPath, { maxWidth: 480, maxHeight: 300 }, root);
    const otherViewer = await openViewer(
      d.socketPath,
      { maxWidth: 480, maxHeight: 300 },
      conv("lb-other-viewer"),
    );
    try {
      await Promise.all([
        viewer.next((m) => m.t === "state"),
        otherViewer.next((m) => m.t === "state"),
      ]);
      await request(
        d.socketPath,
        { op: "tabs", action: "list" },
        holding(child, [portOf(app.url)]),
      );
      await vi.waitFor(() =>
        expect(viewer.messages.some((m) => m.t === "loopback-ports-changed")).toBe(true),
      );
      expect(otherViewer.messages).not.toContainEqual({ t: "loopback-ports-changed" });
    } finally {
      await Promise.all([viewer.close(), otherViewer.close()]);
    }
  });

  it("refuses a granted port for another root's tab", async () => {
    // the device's proxy lets the port through (root A holds it); root B does not hold it
    const port = portOf(app.url);
    const A = conv("lb-a");
    const B = conv("lb-b");
    const a = await request(
      d.socketPath,
      { op: "navigate", url: `${app.url}/` },
      holding(A, [port]),
    );
    expect(a).toMatchObject({ ok: true, page: { title: "App" }, blockedHosts: [] });
    const b = await request(d.socketPath, { op: "navigate", url: `${app.url}/` }, holding(B, []));
    expect(b).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "127.0.0.1", port, layer: "address", class: "loopback" }],
    });
    // a sub-agent of A (same root) reaches it
    const sub = await request(
      d.socketPath,
      { op: "navigate", url: `${app.url}/` },
      holding(conv("lb-a-sub", "lb-a"), [port]),
    );
    expect(sub).toMatchObject({ ok: true, page: { title: "App" } });
  });

  it("follows the root's set from each request", async () => {
    const port = portOf(app.url);
    const A = conv("lb-follow");
    expect(
      await request(d.socketPath, { op: "navigate", url: `${app.url}/` }, holding(A, [port])),
    ).toMatchObject({ ok: true, page: { title: "App" } });
    // absent: the set stays as it was
    expect(
      await request(d.socketPath, { op: "navigate", url: `${app.url}/?again` }, A),
    ).toMatchObject({ ok: true, page: { title: "App" } });
    // the grant ended: the next navigation is refused
    expect(
      await request(d.socketPath, { op: "navigate", url: `${app.url}/?gone` }, holding(A, [])),
    ).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "127.0.0.1", port, layer: "address", class: "loopback" }],
    });
  });

  it("refuses a request whose set is not a set of ports", async () => {
    const r = await request(
      d.socketPath,
      { op: "snapshot" },
      { ...conv("lb-bad"), loopbackPorts: [70000] },
    );
    expect(r).toMatchObject({ ok: false, error: "failed" });
  });

  it("refuses localhost. for another root's tab as the proxy's localhost", async () => {
    const port = portOf(app.url);
    const B = conv("lb-dot-b");
    const r = await request(
      d.socketPath,
      { op: "navigate", url: `http://localhost.:${port}/` },
      holding(B, []),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "localhost", port, layer: "address", class: "loopback" }],
    });
    for (const host of ["LOCALHOST", "127.1", "[::ffff:127.0.0.1]"]) {
      const x = await request(
        d.socketPath,
        { op: "navigate", url: `http://${host}:${port}/` },
        holding(B, []),
      );
      expect(x, host).toMatchObject({ ok: false, error: "blocked" });
      expect(x.blockedHosts[0]).toMatchObject({ port, class: "loopback" });
    }
  });

  it("only notes a local port a page elsewhere requests, and names the page in the panel", async () => {
    const A = conv("lb-probe");
    const v = await openViewer(d.socketPath, { maxWidth: 480, maxHeight: 300 }, A);
    await v.next((m) => m.t === "state");
    const r = await request(
      d.socketPath,
      { op: "navigate", url: "http://site.test/" },
      holding(A, []),
    );
    expect(r).toMatchObject({ ok: true, page: { title: "Site" }, blockedHosts: [] });
    expect(r.ok ? r.text : "").toContain(
      `127.0.0.1:${portOf(other.url)}: local port on the device requested by the page on site.test, refused. A local port is offered for approval only when the browser navigates to it or a page on the device itself requests it.`,
    );
    // a page on the device asking for another local port is offered, naming the page's host
    const page = await startFixtureServer({
      "/": `<!doctype html><title>Local</title><script src="${third.url}/b.js"></script>`,
    });
    open.add(portOf(page.url));
    try {
      const blocked = v.after((m) => m.t === "blocked");
      await request(
        d.socketPath,
        { op: "navigate", url: `${page.url}/` },
        holding(A, [portOf(page.url)]),
      );
      expect(await blocked).toMatchObject({
        t: "blocked",
        port: portOf(third.url),
        kind: "loopback",
        origin: "127.0.0.1",
      });
      expect(v.messages.some((m) => m.t === "blocked" && m.port === portOf(other.url))).toBe(false);
    } finally {
      open.delete(portOf(page.url));
      await page.close();
      await v.close();
    }
  });

  it("applies the panel's refresh to the root the daemon knows for the conversation", async () => {
    const port = portOf(app.url);
    const sub = conv("lb-r-sub", "lb-r");
    // the daemon learns the sub-agent's root from its request
    await request(d.socketPath, { op: "snapshot" }, holding(sub, []));
    expect(
      await request(
        d.socketPath,
        { op: "loopback_ports" },
        holding(conv("lb-r-sub", "lb-r-sub"), [port]),
      ),
    ).toMatchObject({ ok: true });
    // the sub-agent's next call (no set of its own) reaches the port through its root's set
    expect(await request(d.socketPath, { op: "navigate", url: `${app.url}/` }, sub)).toMatchObject({
      ok: true,
      page: { title: "App" },
    });
  });
});

describe("browser daemon loopback asks: who started the request", () => {
  // its own daemon: the file's other tests fill the shared one's tabs
  let d: TestDaemon;
  beforeAll(async () => {
    d = await startTestDaemon({ env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url } });
  });
  afterAll(async () => {
    await d?.stop();
    if (d) removeDir(d.stateDir);
  });
  const note = (port: number) =>
    `127.0.0.1:${port}: local port on the device requested by the page on site.test, refused.`;

  it("a popup a remote page opens to a local port is never an ask", async () => {
    const A = conv("lb-popup");
    const v = await openViewer(d.socketPath, { maxWidth: 480, maxHeight: 300 }, A);
    await v.next((m) => m.t === "state");
    const r = await request(
      d.socketPath,
      { op: "navigate", url: "http://site.test/popup" },
      holding(A, []),
    );
    expect(r).toMatchObject({ ok: true, blockedHosts: [] });
    // the popup's navigation was refused (its tab shows the error page); no reply carries it
    // as a refused host and the panel is not offered it
    await vi.waitFor(async () => {
      const t = await request(d.socketPath, { op: "tabs", action: "list" }, A);
      expect(t.blockedHosts).toEqual([]);
      expect(t.ok ? t.text : "").toContain("chrome-error://");
    });
    expect(v.messages.some((m) => m.t === "blocked" && m.port === portOf(other.url))).toBe(false);
    await v.close();
  });

  it("a remote redirect into a local port is only noted", async () => {
    const A = conv("lb-302");
    const r = await request(
      d.socketPath,
      { op: "navigate", url: "http://site.test/r" },
      holding(A, []),
    );
    // never an ask: no refused host for the kernel, the port only in the note (the failure's own
    // text may come first: Chromium builds surface the refused hop differently)
    expect(r.blockedHosts).toEqual([]);
    expect(r).toMatchObject({ ok: false, error: "unreachable" });
    expect(r.ok ? "" : r.message).toContain(note(portOf(other.url)));
  });

  it("a remote redirect whose refused hop fails with a net error keeps that text before the note", async () => {
    const A = conv("lb-302-net");
    const r = await request(
      d.socketPath,
      { op: "navigate", url: "http://site.test/r2" },
      holding(A, []),
    );
    expect(r.blockedHosts).toEqual([]);
    expect(r).toMatchObject({ ok: false, error: "unreachable" });
    const message = r.ok ? "" : r.message;
    expect(message).toMatch(/could not be loaded \(net::ERR_[A-Z_]+\)/);
    expect(message).toContain(note(portOf(dropped.url)));
  });

  it("the navigate op to a local port is an ask", async () => {
    const A = conv("lb-own");
    const port = portOf(other.url);
    const r = await request(
      d.socketPath,
      { op: "navigate", url: `${other.url}/a.js` },
      holding(A, []),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "127.0.0.1", port, layer: "address", class: "loopback" }],
    });
  });
});

describe("browser daemon loopback asks: page-started navigations and frames", () => {
  // its own daemon: the file's other tests fill the shared one's tabs
  let d: TestDaemon;
  const A = conv("lb-vec");
  beforeAll(async () => {
    d = await startTestDaemon({ env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url } });
  });
  afterAll(async () => {
    await d?.stop();
    if (d) removeDir(d.stateDir);
  });

  /** The page at `url` sends its tab to a closed local port by itself: refused, never an ask. */
  async function noAskAfter(url: string): Promise<void> {
    const r = await request(d.socketPath, { op: "navigate", url }, holding(A, []));
    expect(r.blockedHosts, url).toEqual([]);
    await vi.waitFor(async () => {
      const t = await request(d.socketPath, { op: "tabs", action: "list" }, A);
      expect(t.blockedHosts, url).toEqual([]);
      expect(t.ok ? t.text : "", url).toContain("chrome-error://");
    });
  }

  it("a location assignment of a remote page is never an ask", async () => {
    await noAskAfter("http://site.test/loc");
  });

  it("a meta refresh of a remote page is never an ask", async () => {
    await noAskAfter("http://site.test/meta");
  });

  it("a form a remote page submits is never an ask", async () => {
    await noAskAfter("http://site.test/form");
  });

  it("a remote page's subframe to a local port is only noted", async () => {
    const r = await request(
      d.socketPath,
      { op: "navigate", url: "http://site.test/subframe" },
      holding(A, []),
    );
    expect(r).toMatchObject({ ok: true, page: { title: "Sub" }, blockedHosts: [] });
    expect(r.ok ? r.text : "").toContain(
      `127.0.0.1:${portOf(other.url)}: local port on the device requested by the page on site.test, refused.`,
    );
  });

  it("a remote iframe inside a local page is never an ask", async () => {
    const r = await request(
      d.socketPath,
      { op: "navigate", url: `${framing.url}/` },
      holding(A, [portOf(framing.url)]),
    );
    expect(r).toMatchObject({ ok: true, page: { title: "Framing" }, blockedHosts: [] });
    expect(r.ok ? r.text : "").toContain(
      `127.0.0.1:${portOf(third.url)}: local port on the device requested by the page on site.test, refused.`,
    );
  });

  it("a remote iframe that turns itself into a data: page inside a local page is never an ask", async () => {
    const port = portOf(third.url);
    const r = await request(
      d.socketPath,
      { op: "navigate", url: `${framing.url}/data` },
      holding(A, [portOf(framing.url)]),
    );
    expect(r).toMatchObject({ ok: true, page: { title: "FramingData" }, blockedHosts: [] });
    // the data: frame's request lands with this reply or a later one: only ever as a note
    let text = r.ok ? (r.text ?? "") : "";
    await vi.waitFor(async () => {
      if (!text.includes(`127.0.0.1:${port}:`)) {
        const t = await request(d.socketPath, { op: "tabs", action: "list" }, A);
        expect(t.blockedHosts).toEqual([]);
        text += t.ok ? (t.text ?? "") : "";
      }
      expect(text).toContain(`127.0.0.1:${port}: local port on the device requested by a page`);
    });
  });

  it("back and forward to a local port are never an ask; a reload of a local page is", async () => {
    const port = portOf(app.url);
    expect(
      await request(d.socketPath, { op: "navigate", url: `${app.url}/` }, holding(A, [port])),
    ).toMatchObject({ ok: true, page: { title: "App" } });
    expect(
      await request(d.socketPath, { op: "navigate", url: "http://site.test/" }, holding(A, [port])),
    ).toMatchObject({ ok: true, page: { title: "Site" } });
    // the grant ended: going back to the local page is refused, only noted
    const back = await request(d.socketPath, { op: "navigate", action: "back" }, holding(A, []));
    expect(back.blockedHosts).toEqual([]);
    expect(back.ok).toBe(false);
    // Reopen the local page with the grant, then wait for its document before reloading it.
    const url = `${app.url}/`;
    const reopened = await request(d.socketPath, { op: "navigate", url }, holding(A, [port]));
    expect(reopened.ok).toBe(true);
    await vi.waitFor(async () => {
      const current = await request(d.socketPath, { op: "tabs", action: "list" }, A);
      expect(current).toMatchObject({ ok: true, page: { url, title: "App" } });
    });
    const reload = await request(
      d.socketPath,
      { op: "navigate", action: "reload" },
      holding(A, []),
    );
    expect(reload).toMatchObject({
      ok: false,
      error: "blocked",
      blockedHosts: [{ host: "127.0.0.1", port, layer: "address", class: "loopback" }],
    });
  });
});

describe("loopback hosts as the device's proxy canonicalizes them", () => {
  it("maps every spelling of a loopback grant host to it, and nothing else", () => {
    expect(loopbackGrantHostOf("localhost.")).toBe("localhost");
    expect(loopbackGrantHostOf("LocalHost")).toBe("localhost");
    expect(loopbackGrantHostOf("127.1")).toBe("127.0.0.1");
    expect(loopbackGrantHostOf("[::ffff:127.0.0.1]")).toBe("127.0.0.1");
    expect(loopbackGrantHostOf("[::ffff:7f00:1]")).toBe("127.0.0.1");
    expect(loopbackGrantHostOf("[::1]")).toBe("[::1]");
    expect(loopbackGrantHostOf("::1")).toBe("[::1]");
    for (const h of ["127.0.0.2", "a.localhost", "localhost..", "example.com", "10.0.0.1"])
      expect(loopbackGrantHostOf(h), h).toBeUndefined();
    expect(canonicalHost("Example.COM.")).toBe("example.com");
  });
});

describe("browser daemon loopback ports across a restart", () => {
  it("keeps the tree's ports when the service restarts", async () => {
    const port = portOf(app.url);
    const env = { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url };
    const first = await startTestDaemon({ env });
    try {
      const A = conv("lb-restart");
      await request(first.socketPath, { op: "snapshot" }, holding(A, [port]));
      await first.stop();
      const second = await startTestDaemon({ env, stateDir: first.stateDir });
      try {
        expect(
          await request(second.socketPath, { op: "navigate", url: `${app.url}/` }, A),
        ).toMatchObject({ ok: true, page: { title: "App" } });
      } finally {
        await second.stop();
      }
    } finally {
      removeDir(first.stateDir);
    }
  });
});
