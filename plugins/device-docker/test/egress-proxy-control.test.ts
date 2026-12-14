import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import {
  type AddressInfo,
  connect,
  createServer as createNetServer,
  type Server as NetServer,
  Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addressClass,
  allowDigest,
  allowHostError,
  controlRequest,
  createControlServer,
  createEgressProxy,
  createEgressState,
  createSocksProxy,
  type EgressState,
  main,
  parseAllowConfig,
  parsePrivateHost,
} from "../egress-proxy/proxy.mjs";
import { egressAllowDigest } from "../src/provider.js";

/**
 * In-place list changes of the egress proxy (no Docker): the control request and its validation,
 * the swap, the connection registry (a widening keeps open tunnels; a narrowing closes CONNECT,
 * SOCKS and HTTP-forward connections to removed hosts, also those still resolving or connecting,
 * and keeps the others), the denied ranges refreshed by the same request, restart from the config
 * file, and the idempotent digest.
 */

const quiet = () => {};
const A = "a.example.com";
const B = "b.example.com";
const C = "c.example.com";

/** A long-lived upstream: answers each line it receives with `echo:<line>`, never closes on its own. */
let echo: NetServer;
let echoPort: number;
const upstreams = new Set<Socket>();
/** A plain HTTP target whose response body never ends until the client goes away. */
let slowHttp: Server;
let slowHttpPort: number;

beforeAll(async () => {
  echo = createNetServerEcho();
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  echoPort = (echo.address() as AddressInfo).port;
  slowHttp = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("first-chunk\n");
  });
  await new Promise<void>((r) => slowHttp.listen(0, "127.0.0.1", r));
  slowHttpPort = (slowHttp.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const s of upstreams) s.destroy();
  slowHttp.closeAllConnections();
  await Promise.all([new Promise((r) => echo.close(r)), new Promise((r) => slowHttp.close(r))]);
});

function createNetServerEcho(): NetServer {
  return createNetServer((s) => {
    upstreams.add(s);
    s.on("close", () => upstreams.delete(s));
    s.on("error", () => s.destroy());
    s.setEncoding("utf8");
    let buf = "";
    s.on("data", (c: string) => {
      buf += c;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        s.write(`echo:${buf.slice(0, nl)}\n`);
        buf = buf.slice(nl + 1);
      }
    });
  });
}

const servers: (Server | NetServer)[] = [];
const accepted = new Set<Socket>();
afterEach(async () => {
  for (const s of accepted) s.destroy();
  accepted.clear();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

const listen = async <T extends Server | NetServer>(s: T): Promise<number> => {
  servers.push(s);
  s.on("connection", (c: Socket) => {
    accepted.add(c);
    c.once("close", () => accepted.delete(c));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

/** The three test names, pinned to the local upstreams (pinned names skip the address checks). */
const testHosts = { [A]: "127.0.0.1", [B]: "127.0.0.1", [C]: "127.0.0.1" };

const newState = (hosts: string[], extra: { deniedCidrs?: string[]; tagsDir?: string } = {}) =>
  createEgressState({ mode: "allowlist", allowHosts: hosts, testHosts, log: quiet, ...extra });

/** An apply of the instance's rules (no command tag). */
const apply = async (state: EgressState, config: unknown, privateHosts: string[] = []) =>
  (await state.apply(0, config, privateHosts)).digest;

const cfgOf = (hosts: string[], deniedCidrs: string[] = []) => ({
  mode: "allowlist" as const,
  hosts,
  deniedCidrs,
});

/** Starts both listeners on one state; returns their ports. */
const start = async (
  state: EgressState,
  connectFn?: Parameters<typeof createEgressProxy>[0]["connect"],
) => {
  const seams = { state, log: quiet, ...(connectFn && { connect: connectFn }) };
  const http = await listen(createEgressProxy(seams));
  const socks = await listen(createSocksProxy(seams));
  return { http, socks };
};

/** A line-oriented client on an open tunnel: `say` sends a line and waits for its echo. */
interface Tunnel {
  socket: Socket;
  say(line: string): Promise<string>;
  closed: Promise<void>;
  /** Everything received before the tunnel was up (CONNECT status line, SOCKS reply). */
  preamble: Buffer;
}

const wrap = (socket: Socket, preamble: Buffer, rest: string): Tunnel => {
  let buf = rest;
  let waiter: ((line: string) => void) | null = null;
  socket.setEncoding("utf8");
  socket.on("data", (c: string) => {
    buf += c;
    const nl = buf.indexOf("\n");
    if (nl >= 0 && waiter) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const w = waiter;
      waiter = null;
      w(line);
    }
  });
  const closed = new Promise<void>((r) => socket.once("close", () => r()));
  return {
    socket,
    preamble,
    closed,
    say: (line) =>
      new Promise((resolve, reject) => {
        waiter = resolve;
        socket.once("close", () => reject(new Error("tunnel closed")));
        socket.write(`${line}\n`);
      }),
  };
};

/** Opens a CONNECT tunnel to `host` at the echo upstream. */
const connectTunnel = (port: number, host: string) =>
  new Promise<Tunnel>((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    let got = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      got = Buffer.concat([got, c]);
      const end = got.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData);
      const head = got.subarray(0, end + 4);
      if (!head.toString().startsWith("HTTP/1.1 200")) {
        reject(new Error(head.toString()));
        return;
      }
      resolve(wrap(s, head, got.subarray(end + 4).toString()));
    };
    s.on("data", onData);
    s.on("error", reject);
    s.on("close", () => reject(new Error("closed")));
    s.write(`CONNECT ${host}:${echoPort} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  });

const socksRequest = (host: string, port: number) => {
  const h = Buffer.from(host, "latin1");
  const p = Buffer.alloc(2);
  p.writeUInt16BE(port);
  return Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, p]);
};

/** Opens a SOCKS5 tunnel to `host` at the echo upstream. */
const socksTunnel = (port: number, host: string) =>
  new Promise<Tunnel>((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    let got = Buffer.alloc(0);
    let requested = false;
    const onData = (c: Buffer) => {
      got = Buffer.concat([got, c]);
      if (!requested && got.length >= 2) {
        requested = true;
        got = got.subarray(2);
        s.write(socksRequest(host, echoPort));
      }
      if (requested && got.length >= 10) {
        s.off("data", onData);
        if (got[1] !== 0) {
          reject(new Error(`SOCKS reply ${got[1]}`));
          return;
        }
        resolve(wrap(s, got.subarray(0, 10), got.subarray(10).toString()));
      }
    };
    s.on("data", onData);
    s.on("error", reject);
    s.on("close", () => reject(new Error("closed")));
    s.write(Buffer.from([5, 1, 0]));
  });

/** Sends an absolute-URL GET to `host` at the slow HTTP target; resolves once the first chunk arrived. */
const httpForward = (port: number, host: string) =>
  new Promise<{ socket: Socket; head: string; closed: Promise<void> }>((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    let got = "";
    const closed = new Promise<void>((r) => s.once("close", () => r()));
    s.setEncoding("utf8");
    s.on("data", (c: string) => {
      got += c;
      if (got.includes("first-chunk") || got.startsWith("HTTP/1.1 4")) {
        resolve({ socket: s, head: got, closed });
      }
    });
    s.on("error", reject);
    s.write(`GET http://${host}:${slowHttpPort}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  });

describe("control request validation", () => {
  it("accepts an allowlist of valid hosts and denied CIDRs", () => {
    expect(parseAllowConfig(cfgOf([A, "*.example.org"], ["203.0.113.0/24"]))).toEqual(
      cfgOf([A, "*.example.org"], ["203.0.113.0/24"]),
    );
    expect(parseAllowConfig({ mode: "allowlist", hosts: [A] })).toEqual(cfgOf([A]));
  });

  it("refuses the whole message on one bad entry or another mode; an empty allowlist is fine", () => {
    for (const bad of [
      null,
      [],
      "x",
      { mode: "open", hosts: [A] },
      { mode: "allowlist", hosts: "a.example.com" },
      cfgOf([A, "10.0.0.1"]),
      cfgOf([A, "localhost"]),
      cfgOf([A, "printer.local"]),
      cfgOf([A, "Upper.Example.com"]),
      cfgOf([A, "*."]),
      cfgOf([A, "a.example.com/x"]),
      cfgOf([A, 7 as unknown as string]),
      cfgOf([A], ["not-a-cidr"]),
    ]) {
      expect(() => parseAllowConfig(bad), JSON.stringify(bad)).toThrow();
    }
    // nothing public is reachable: the proxy's fail-closed state
    expect(parseAllowConfig({ mode: "allowlist", hosts: [] })).toEqual(cfgOf([]));
    expect(parseAllowConfig({ mode: "open-public", hosts: [A] })).toEqual({
      mode: "open-public",
      hosts: [],
      deniedCidrs: [],
    });
  });

  it("host rules follow validateAllowHost", () => {
    expect(allowHostError("registry.npmjs.org")).toBeNull();
    expect(allowHostError("*.example.com")).toBeNull();
    expect(allowHostError("example")).toMatch(/single-label/);
    expect(allowHostError("1.2.3.4")).not.toBeNull();
    expect(allowHostError("x.internal")).toMatch(/internal-only/);
  });

  it("the provider computes the same digest as the proxy (order and duplicates do not count)", () => {
    const one = cfgOf([B, A, A], ["203.0.113.0/24", "2001:db8::/32"]);
    const two = cfgOf([A, B], ["2001:db8::/32", "203.0.113.0/24"]);
    expect(allowDigest(one)).toBe(allowDigest(two));
    expect(egressAllowDigest(one)).toBe(allowDigest(one));
    expect(allowDigest(cfgOf([A]))).not.toBe(allowDigest(cfgOf([A, B])));
    expect(allowDigest(cfgOf([A]))).not.toBe(allowDigest(cfgOf([A], ["203.0.113.0/24"])));
  });
});

describe("apply", () => {
  it("swaps the list: a removed host is refused, an added one reachable; idempotent by digest", async () => {
    const state = newState([A]);
    const { http } = await start(state);
    await expect(connectTunnel(http, B)).rejects.toThrow(/403/);
    const digest = await apply(state, cfgOf([A, B]));
    expect(digest).toBe(allowDigest(cfgOf([A, B])));
    expect(state.policy.digest).toBe(digest);
    const t = await connectTunnel(http, B);
    expect(await t.say("hi")).toBe("echo:hi");
    t.socket.destroy();
    // the same list again answers at once with the same digest and closes nothing
    const open = await connectTunnel(http, A);
    expect(await apply(state, cfgOf([B, A]))).toBe(digest);
    expect(await open.say("still")).toBe("echo:still");
    open.socket.destroy();
    await apply(state, cfgOf([B]));
    await expect(connectTunnel(http, A)).rejects.toThrow(/403/);
  });

  it("a refused request leaves the rules in force", async () => {
    const state = newState([A]);
    const before = state.policy;
    await expect(apply(state, cfgOf([A, "10.0.0.1"]))).rejects.toThrow(/Invalid allowlist host/);
    await expect(apply(state, cfgOf([A]), ["bad host"])).rejects.toThrow(/Invalid private host/);
    await expect(state.apply(0, cfgOf([A]), [], "Not A Tag")).rejects.toThrow(/tag/);
    expect(state.policy).toBe(before);
  });

  it("the public network changes in place both ways, open-public and allowlist", async () => {
    const state = createEgressState({ mode: "open-public", testHosts, log: quiet });
    const { http } = await start(state);
    const t = await connectTunnel(http, B);
    await apply(state, cfgOf([A]));
    expect(state.policy.mode).toBe("allowlist");
    // the open tunnel to B is closed by the narrowing, and B is refused now
    await t.closed;
    await expect(connectTunnel(http, B)).rejects.toThrow(/403/);
    await apply(state, { mode: "open-public", hosts: [], deniedCidrs: [] });
    expect(state.policy.mode).toBe("open-public");
    const again = await connectTunnel(http, B);
    expect(await again.say("hi")).toBe("echo:hi");
    again.socket.destroy();
  });

  it("starts closed: with no rules applied nothing public is reachable", async () => {
    const state = createEgressState({ testHosts, log: quiet });
    const { http } = await start(state);
    await expect(connectTunnel(http, A)).rejects.toThrow(/403/);
  });

  it("a widening keeps every open tunnel (CONNECT, SOCKS, HTTP forward)", async () => {
    const state = newState([A]);
    const { http, socks } = await start(state);
    const c = await connectTunnel(http, A);
    const s = await socksTunnel(socks, A);
    const f = await httpForward(http, A);
    expect(f.head).toMatch(/^HTTP\/1\.1 200/);
    await apply(state, cfgOf([A, B]));
    expect(await c.say("one")).toBe("echo:one");
    expect(await s.say("two")).toBe("echo:two");
    expect(f.socket.destroyed).toBe(false);
    for (const t of [c.socket, s.socket, f.socket]) t.destroy();
  });

  it("a narrowing closes CONNECT, SOCKS and HTTP-forward connections to removed hosts and keeps the others", async () => {
    const state = newState([A, B, "*.wild.example.com"]);
    const { http, socks } = await start(state);
    const gone = [
      await connectTunnel(http, B),
      await socksTunnel(socks, B),
      await connectTunnel(http, "x.wild.example.com").catch(() => null),
    ];
    const forwardGone = await httpForward(http, B);
    const kept = [await connectTunnel(http, A), await socksTunnel(socks, A)];
    const forwardKept = await httpForward(http, A);
    expect(state.connections).toBeGreaterThanOrEqual(6);

    await apply(state, cfgOf([A]));
    // closed before apply resolved: the closes were issued synchronously with the swap
    for (const t of gone) if (t) await t.closed;
    await forwardGone.closed;
    expect(await kept[0]?.say("a")).toBe("echo:a");
    expect(await kept[1]?.say("b")).toBe("echo:b");
    expect(forwardKept.socket.destroyed).toBe(false);
    // and no new connection to a removed host opens
    await expect(connectTunnel(http, B)).rejects.toThrow(/403/);
    await expect(socksTunnel(socks, B)).rejects.toThrow(/SOCKS reply 2/);
    for (const t of [...kept.map((k) => k?.socket), forwardKept.socket]) t?.destroy();
  });

  it("wildcards are judged by hostAllowed, not by equality with the old entries", async () => {
    const state = newState(["*.example.com"]);
    const { http } = await start(state);
    const t = await connectTunnel(http, A);
    // a list that still covers a.example.com through another entry keeps the tunnel
    await apply(state, cfgOf([A, "z.example.org"]));
    expect(await t.say("x")).toBe("echo:x");
    await apply(state, cfgOf(["z.example.org"]));
    await t.closed;
    expect(t.socket.destroyed).toBe(true);
  });

  it("drops a connection still connecting to a removed host when the narrowing lands", async () => {
    // the transport holds every dial until released
    const held: (() => void)[] = [];
    const dials: Socket[] = [];
    const slowConnect = (o: { host: string; port: number; allowHalfOpen: boolean }) => {
      const s = new Socket({ allowHalfOpen: o.allowHalfOpen });
      dials.push(s);
      held.push(() => s.connect(o.port, o.host));
      return s;
    };
    const state = newState([A, B]);
    const { http, socks } = await start(state, slowConnect);
    const results = [B, A].map((h) =>
      connectTunnel(http, h).then(
        (t) => ({ ok: true as const, t }),
        (e: Error) => ({ ok: false as const, e }),
      ),
    );
    const socksB = socksTunnel(socks, B).then(
      () => "open",
      (e: Error) => e.message,
    );
    await expect.poll(() => held.length).toBe(3);
    await apply(state, cfgOf([A]));
    // the clients of B are closed at once, before their dials complete
    for (const f of held.splice(0)) f();
    const [b, a] = await Promise.all(results);
    expect(b?.ok).toBe(false);
    expect(await socksB).not.toBe("open");
    expect(a?.ok).toBe(true);
    if (a?.ok) {
      expect(await a.t.say("ok")).toBe("echo:ok");
      a.t.socket.destroy();
    }
    // the upstream dials of B were dropped once they connected
    await expect.poll(() => dials.filter((d) => !d.destroyed).length).toBeLessThanOrEqual(1);
  });

  it("drops a connection still resolving a removed host when the narrowing lands (never dialled)", async () => {
    let release: ((v: { address: string }[]) => void) | undefined;
    const lookup = (_h: string) =>
      new Promise<{ address: string }[]>((r) => {
        release = r;
      });
    let dialled = 0;
    const state = createEgressState({
      mode: "allowlist",
      allowHosts: ["slow.example.com", A],
      testHosts,
      log: quiet,
    });
    const http = await listen(
      createEgressProxy({
        state,
        lookup,
        log: quiet,
        connect: (o) => {
          dialled++;
          return connect(o.port, o.host);
        },
      }),
    );
    const pending = connectTunnel(http, "slow.example.com").then(
      () => "open",
      () => "closed",
    );
    await expect.poll(() => release !== undefined).toBe(true);
    expect(state.connections).toBe(1);
    await apply(state, cfgOf([A]));
    expect(await pending).toBe("closed");
    release?.([{ address: "8.8.8.8" }]);
    await expect.poll(() => state.connections).toBe(0);
    expect(dialled).toBe(0);
  });

  it("refreshes the denied ranges: an open connection into a newly denied range closes", async () => {
    const state = createEgressState({ mode: "allowlist", allowHosts: [A], log: quiet });
    // not through a listener: a resolved public address is recorded by keep()
    const client = new EventEmitter() as unknown as Socket & EventEmitter;
    let destroyed = 0;
    (client as unknown as { destroy(): void }).destroy = () => {
      destroyed++;
    };
    const up = Object.assign(new EventEmitter(), {
      remoteAddress: "::ffff:203.0.114.9",
      destroy: () => {
        destroyed++;
      },
    }) as unknown as Socket;
    const entry = state.admit(A, client);
    expect(state.keep(entry, up)).toBe(true);
    await apply(state, cfgOf([A], ["203.0.114.0/24"]));
    expect(destroyed).toBe(2);
    expect(state.connections).toBe(0);
    // and one still connecting when the ranges change is refused once it connects
    const late = state.admit(A, client);
    await apply(state, cfgOf([A, B], ["203.0.114.0/24"]));
    expect(state.keep(late, up)).toBe(false);
  });
});

describe("private hosts per command", () => {
  const fake = (exitDir?: string) => {
    const state = createEgressState({
      mode: "allowlist",
      allowHosts: [],
      log: quiet,
      ...(exitDir && { exitDir }),
    });
    let destroyed = 0;
    const sock = (address?: string) =>
      Object.assign(new EventEmitter(), {
        ...(address && { remoteAddress: address }),
        destroy: () => {
          destroyed++;
        },
      }) as unknown as Socket;
    return { state, sock, destroyed: () => destroyed };
  };

  it("a command holds only its own private hosts; dropping one closes its connection at once", async () => {
    const { state, sock, destroyed } = fake();
    await state.apply(0, cfgOf([]), ["10.1.2.3"], "cmd-a");
    await state.apply(0, cfgOf([]), [], "cmd-b");
    expect(state.privateHostsOf("cmd-a")).toEqual([{ host: "10.1.2.3", port: null }]);
    expect(state.privateHostsOf("cmd-b")).toEqual([]);
    expect(state.privateHostsOf(null)).toEqual([]);

    // a connection of cmd-a, admitted as a private host and connected
    const entry = state.admit("10.1.2.3", sock(), undefined, { tag: "cmd-a", port: 80 });
    entry.private = true;
    expect(state.keep(entry, sock("10.1.2.3"))).toBe(true);
    // another command's apply does not touch it
    await state.apply(0, cfgOf([]), [], "cmd-b");
    expect(destroyed()).toBe(0);
    // the narrowing of its own hosts closes it before the apply answers
    await state.apply(0, cfgOf([]), [], "cmd-a");
    expect(destroyed()).toBe(2);
    expect(state.connections).toBe(0);
  });

  it("retiring a finished command closes its sockets and keeps its report", async () => {
    const d = mkdtempSync(join(tmpdir(), "egress-complete-"));
    const { state, sock, destroyed } = fake(d);
    await state.apply(0, cfgOf([]), ["10.1.2.3"], "cmd-a");
    const entry = state.admit("10.1.2.3", sock(), undefined, { tag: "cmd-a", port: 80 });
    entry.private = true;
    expect(state.keep(entry, sock("10.1.2.3"))).toBe(true);
    state.recordAccess("cmd-a", "10.1.2.3");
    writeFileSync(join(d, "cmd-a.exit"), '{"code":0}');
    expect(state.report("cmd-a").privateAccess).toEqual(["10.1.2.3"]);
    expect(state.privateHostsOf("cmd-a")).toEqual([]);
    expect(destroyed()).toBe(2);
    expect(state.connections).toBe(0);
  });

  it("the instance's private hosts (no tag) are what a request without credentials gets", async () => {
    const { state } = fake();
    await state.apply(0, cfgOf([]), ["nas:445"], null);
    expect(state.privateHostsOf(null)).toEqual([{ host: "nas", port: 445 }]);
    expect(state.privateHostsOf("cmd-a")).toEqual([]);
  });

  it("an apply without private hosts keeps the instance's; a command's tag without them has none", async () => {
    const { state } = fake();
    await state.apply(0, cfgOf([]), ["nas"], null);
    // a file call: its public network only
    await state.apply(0, cfgOf([A]));
    expect(state.privateHostsOf(null)).toEqual([{ host: "nas", port: null }]);
    expect(state.policy.allowHosts).toEqual([A]);
    await state.apply(0, cfgOf([]), undefined, "cmd-a");
    expect(state.privateHostsOf("cmd-a")).toEqual([]);
    // explicit empty lists replace
    await state.apply(0, cfgOf([]), [], null);
    expect(state.privateHostsOf(null)).toEqual([]);
  });

  it("cloud metadata names are never private hosts", () => {
    for (const name of ["metadata", "metadata.google.internal", "instance-data:80"]) {
      expect(parsePrivateHost(name), name).toBeNull();
    }
    expect(parsePrivateHost("nas.local:445")).toEqual({ host: "nas.local", port: 445 });
  });

  it("reports the exit record of a finished background command from the records volume", () => {
    const d = mkdtempSync(join(tmpdir(), "egress-exit-"));
    writeFileSync(join(d, "done-tag.exit"), '{"code": 3}');
    writeFileSync(join(d, "killed-tag.exit"), '{"code": null}');
    writeFileSync(join(d, "timeout-tag.exit"), '{"code": null, "timedOut": true}');
    writeFileSync(join(d, "invalid-tag.exit"), '{"code": 124, "timedOut": true}');
    writeFileSync(join(d, "bad-tag.exit"), "{");
    const state = createEgressState({ exitDir: d, log: quiet });
    expect(state.report("done-tag").exit).toEqual({ code: 3 });
    expect(state.report("killed-tag").exit).toEqual({ code: null });
    expect(state.report("timeout-tag").exit).toEqual({ code: null, timedOut: true });
    expect(state.report("invalid-tag").exit).toBeNull();
    expect(state.report("bad-tag").exit).toBeNull();
    expect(state.report("other-tag").exit).toBeNull();
  });

  it("reports what a command was refused and reached, deduplicated and bounded", async () => {
    const { state } = fake();
    await state.apply(0, cfgOf([]), [], "cmd-a");
    for (let i = 0; i < 40; i++) state.recordAsk("cmd-a", `10.0.0.${i}`);
    state.recordAsk("cmd-a", "10.0.0.1");
    state.recordAccess("cmd-a", "nas");
    state.recordAccess("cmd-a", "nas");
    state.recordAsk(null, "10.9.9.9");
    const r = state.report("cmd-a");
    expect(r.asks).toHaveLength(20);
    expect(new Set(r.asks).size).toBe(20);
    expect(r.privateAccess).toEqual(["nas"]);
    expect(state.report("cmd-b")).toMatchObject({ asks: [], privateAccess: [] });
  });
});

describe("control socket", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "egress-control-"));

  it("main starts closed and takes FENCE as the create-time token; a bad one stops the proxy", () => {
    const d = dir();
    const env = {
      PORT: "0",
      SOCKS_PORT: "0",
      CONTROL_SOCKET: join(d, "control.sock"),
      TAGS_DIR: join(d, "tags"),
    };
    for (const [fence, want] of [
      ["12", 12],
      [undefined, 0],
    ] as const) {
      const started = main({ ...env, ...(fence !== undefined && { FENCE: fence }) });
      try {
        expect(started.state.fence).toBe(want);
        expect(started.state.policy.mode).toBe("allowlist");
        expect(started.state.policy.allowHosts).toEqual([]);
      } finally {
        started.control.close();
        started.socks.close();
        started.http.close();
      }
    }
    expect(() => main({ ...env, FENCE: "-1" })).toThrow(/FENCE/);
  });

  it("without a usable control location the proxy still serves, closed", async () => {
    const d = dir();
    const started = main({
      PORT: "0",
      SOCKS_PORT: "0",
      CONTROL_SOCKET: join(d, "missing-dir", "control.sock"),
    });
    try {
      if (!started.http.listening) await new Promise((r) => started.http.once("listening", r));
      expect(started.http.listening).toBe(true);
    } finally {
      started.socks.close();
      started.http.close();
    }
  });

  it("registers a command's tag once: the record outlives the process and says it ran", async () => {
    const d = dir();
    const tagsDir = join(d, "tags");
    const state = newState([A], { tagsDir });
    const first = await state.apply(0, cfgOf([A]), [], "tag-1");
    expect(first).toMatchObject({ created: true });
    const again = await state.apply(0, cfgOf([A]), [], "tag-1");
    expect(again).toMatchObject({ created: false, startedAt: first.startedAt });
    expect(JSON.parse(readFileSync(join(tagsDir, "tag-1"), "utf8")).startedAt).toBe(
      first.startedAt,
    );
    // a proxy that restarts has no rules in memory but still knows the tag
    const restarted = newState([], { tagsDir });
    expect(restarted.report("tag-1")).toEqual({
      asks: [],
      privateAccess: [],
      startedAt: first.startedAt,
      exit: null,
      launched: false,
    });
    expect(restarted.report("tag-2").startedAt).toBeNull();
  });

  it("acknowledges a closed recovery replay without granting any access", async () => {
    const tagsDir = join(dir(), "tags");
    const original = newState([], { tagsDir });
    const first = await original.apply(2, cfgOf([A]), ["10.1.2.3"], "retry");
    const state = newState([], { tagsDir });
    // Host interfaces can change between proxy creation and a retry.
    const denied = ["192.0.2.17/32"];
    const delayed = state.reserve(2);
    expect(
      await state.apply(2, cfgOf([A], denied), ["10.1.2.3"], "retry", state.reserve(2)),
    ).toMatchObject({
      created: false,
      startedAt: first.startedAt,
      closedReplay: true,
      digest: allowDigest(cfgOf([], denied)),
    });
    expect(state.policy.digest).toBe(allowDigest(cfgOf([], denied)));
    expect(state.privateHostsOf("retry")).toEqual([]);
    expect(state.policy.allowHosts).toEqual([]);
    await expect(state.apply(2, cfgOf([A]), [], null, delayed)).rejects.toThrow(/stale/i);
    await state.apply(2, cfgOf([B]));
    await expect(state.apply(2, cfgOf([A]), [], "retry")).rejects.toThrow(/stale/i);
    expect(state.policy.allowHosts).toEqual([B]);
  });

  it("refreshes interface denials at the same fence without replaying a tag or restoring grants", async () => {
    const state = newState([], { tagsDir: join(dir(), "tags") });
    const hosts = ["10.1.2.3"];
    const first = await state.apply(
      2,
      cfgOf([A, B], ["10.1.2.4/32"]),
      hosts,
      "retry",
      state.reserve(2),
    );
    const stale = state.reserve(2);
    const current = cfgOf([B, A], ["10.1.2.3/32", "fd00::9/128"]);
    expect(addressClass("10.1.2.3", state.policy.denied)).toBe("private");
    let destroyed = 0;
    const socket = (remoteAddress?: string) =>
      Object.assign(new EventEmitter(), {
        remoteAddress,
        destroy: () => {
          destroyed++;
        },
      }) as unknown as Socket;
    const client = socket();
    const upstream = socket("10.1.2.3");
    const entry = state.admit("10.1.2.3", client, undefined, { tag: "retry", port: 80 });
    entry.private = true;
    expect(state.keep(entry, upstream)).toBe(true);
    const retry = await state.apply(2, current, hosts, "retry", state.reserve(2));
    expect(destroyed).toBe(2);
    expect(state.connections).toBe(0);
    const effective = allowDigest(cfgOf([A, B], [...current.deniedCidrs, "10.1.2.4/32"]));
    expect(retry).toMatchObject({ created: false, startedAt: first.startedAt, digest: effective });
    expect(state.privateHostsOf("retry")).toEqual([{ host: "10.1.2.3", port: null }]);
    for (const address of ["10.1.2.3", "10.1.2.4", "fd00::9"]) {
      expect(addressClass(address, state.policy.denied)).toBe("closed");
    }
    await expect(state.apply(2, cfgOf([A]), hosts, "retry", stale)).rejects.toThrow(/stale/i);
    expect(await state.apply(2, cfgOf([A, B]), hosts, "retry", stale)).toMatchObject({
      created: false,
      startedAt: first.startedAt,
      digest: effective,
    });
    await expect(state.apply(2, current, ["10.9.8.7"], "retry", state.reserve(2))).rejects.toThrow(
      /stale/i,
    );
    await expect(
      state.apply(2, cfgOf([A, B, C]), hosts, "retry", state.reserve(2)),
    ).rejects.toThrow(/stale/i);
    expect(state.policy.digest).toBe(effective);
  });

  it("rejects changed tag rules even when the current policy matches them or the proxy restarted", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([], { tagsDir });
    await state.apply(2, cfgOf([A]), [], "original");
    await state.apply(2, cfgOf([B]), [], "other");
    await expect(state.apply(2, cfgOf([B]), [], "original")).rejects.toThrow(/stale/i);
    const restarted = newState([], { tagsDir });
    await expect(restarted.apply(2, cfgOf([B]), [], "original")).rejects.toThrow(/stale/i);
    expect(restarted.policy.allowHosts).toEqual([]);
  });

  it("binds a higher-generation retry to its accepted rules across restart without replacing the launch inode", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([], { tagsDir });
    const first = await state.apply(1, cfgOf([A]), ["10.1.2.3"], "kept");
    const inode = statSync(join(tagsDir, "kept")).ino;
    await state.apply(2, cfgOf([]), [], "kept");
    for (const proxy of [state, newState([], { tagsDir })]) {
      await expect(proxy.apply(2, cfgOf([]), ["10.9.8.7"], "kept")).rejects.toThrow(/stale/i);
      await expect(proxy.apply(2, cfgOf([A]), [], "kept")).rejects.toThrow(/stale/i);
      expect(await proxy.apply(2, cfgOf([]), [], "kept")).toMatchObject({
        created: false,
        startedAt: first.startedAt,
      });
    }
    expect(statSync(join(tagsDir, "kept")).ino).toBe(inode);
  });

  it("bounds retained denials and closes both address families when the receipt would overflow", async () => {
    const state = newState([], { tagsDir: join(dir(), "tags") });
    const old = Array.from(
      { length: 4096 },
      (_, i) => `10.11.${Math.floor(i / 256)}.${i % 256}/32`,
    );
    await state.apply(1, cfgOf([A], old), [], "retry");
    const reply = await state.apply(1, cfgOf([A], ["10.20.30.40/32"]), [], "retry");
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(128 * 1024);
    expect(state.policy.deniedCidrs).toHaveLength(3);
    for (const address of ["10.11.0.1", "10.20.30.40", "8.8.8.8", "2606:4700:4700::1111"]) {
      expect(addressClass(address, state.policy.denied)).toBe("closed");
    }
    await state.apply(1, cfgOf([A]), [], "fresh");
    expect(addressClass("8.8.8.8", state.policy.denied)).toBe("public");
  });

  it("a repeated tag advances the generation, revokes tunnels and preserves private access", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([], { tagsDir });
    const first = await state.apply(1, cfgOf([A]), ["10.1.2.3"], "repeat");
    const { http } = await start(state);
    const tunnel = await connectTunnel(http, A);
    const again = await state.apply(2, cfgOf([]), ["10.9.8.7"], "repeat");
    expect(again).toEqual({
      created: false,
      startedAt: first.startedAt,
      digest: allowDigest(cfgOf([])),
    });
    await tunnel.closed;
    expect(state.privateHostsOf("repeat")).toEqual([{ host: "10.1.2.3", port: null }]);
    await expect(state.apply(2, cfgOf([A]), [], "repeat")).rejects.toThrow(/stale/i);
    expect(state.policy.allowHosts).toEqual([]);
    await state.apply(3, cfgOf([]), [], "repeat");
    expect(newState([], { tagsDir }).fence).toBe(3);
  });

  it.each(["write", "rename"])(
    "a failed fence %s leaves no phantom tag on restart",
    async (failure) => {
      const tagsDir = join(dir(), "tags");
      const state = newState([], { tagsDir });
      const retained = await state.apply(1, cfgOf([]), [], "kept");
      state.stop(["stopped"]);
      const file = join(tagsDir, ".network-fence", "current");
      const blocked = failure === "write" ? `${file}.tmp` : file;
      if (failure === "rename") renameSync(file, `${file}.saved`);
      mkdirSync(blocked);
      try {
        await expect(state.apply(2, cfgOf([A]), [], "fresh")).rejects.toThrow();
        await expect(state.apply(2, cfgOf([A]), [], "kept")).rejects.toThrow();
      } finally {
        rmdirSync(blocked);
        if (failure === "rename") renameSync(`${file}.saved`, file);
      }
      expect(state.fence).toBe(1);
      expect(state.policy.allowHosts).toEqual([]);
      const restarted = newState([], { tagsDir });
      expect(restarted.report("fresh").startedAt).toBeNull();
      expect(restarted.report("kept").startedAt).toBe(retained.startedAt);
      expect(restarted.isStopped("stopped")).toBe(true);
      expect((await restarted.apply(2, cfgOf([A]), [], "fresh")).created).toBe(true);
      expect((await restarted.apply(2, cfgOf([A]), [], "fresh")).created).toBe(false);
    },
  );

  it("checks the generation inside publication and recovers only its high-water mark", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([], { tagsDir });
    const delayed = state.reserve(1);
    await state.apply(2, cfgOf([A]));
    await expect(state.apply(1, cfgOf([A]), [], "late", delayed)).rejects.toMatchObject({
      current: 2,
    });
    await expect(state.apply(3, cfgOf(["bad host"]))).rejects.toThrow();
    expect(state.fence).toBe(2);
    expect(state.policy.allowHosts).toEqual([A]);
    const restarted = newState([], { tagsDir });
    expect(restarted.fence).toBe(2);
    expect(restarted.policy.allowHosts).toEqual([]);
    await expect(restarted.apply(1, cfgOf([B]))).rejects.toMatchObject({ current: 2 });
    expect((await restarted.apply(2, cfgOf([]), [], "late")).created).toBe(true);
  });

  it("lets a newer generation narrow even if an older holder reserved later", async () => {
    const state = newState([]);
    const newer = state.reserve(2);
    await state.apply(1, cfgOf([A]), [], null, state.reserve(1));
    await state.apply(2, cfgOf([]), [], null, newer);
    expect(state.fence).toBe(2);
    expect(state.policy.allowHosts).toEqual([]);
  });

  it("fails closed on a failed write or damaged generation record", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([], { tagsDir });
    await state.apply(4, cfgOf([]));
    const path = join(tagsDir, ".network-fence", "current");
    mkdirSync(`${path}.tmp`);
    await expect(state.apply(5, cfgOf([A]))).rejects.toThrow();
    expect(state.policy.allowHosts).toEqual([]);
    expect(state.fence).toBe(4);
    expect(newState([], { tagsDir }).fence).toBe(4);
    writeFileSync(path, "invalid");
    expect(() => newState([], { tagsDir })).toThrow(/fence/);
    unlinkSync(path);
    expect(() => newState([], { tagsDir })).toThrow();
  });

  it("invalidates old network tickets on a no-op and on proxy replacement", async () => {
    const state = newState([]);
    const old = state.reserve(0);
    await state.apply(0, cfgOf([]), undefined, null, state.reserve(0));
    await expect(state.apply(0, cfgOf([A]), [], null, old)).rejects.toThrow(/stale/i);
    const fresh = newState([]);
    await expect(fresh.apply(0, cfgOf([A]), [], null, state.reserve(0))).rejects.toThrow(/stale/i);
    expect(fresh.policy.allowHosts).toEqual([]);
  });

  it("accepts bridge churn on a recovery ticket without reopening either bridge", async () => {
    const state = newState([], { tagsDir: join(dir(), "tags") });
    const recovery = state.reserve(2, true);
    const hosts = ["10.2.3.4"];
    await state.apply(2, cfgOf([A], ["10.1.2.4/32"]), hosts, null, state.reserve(2));
    const next = cfgOf([A], ["10.1.2.5/32"]);
    const result = await state.apply(2, next, [], "fresh", recovery);
    expect(result.created).toBe(true);
    await state.apply(2, next, undefined, null, recovery);
    await state.apply(2, next, hosts, null, recovery);
    for (const address of ["10.1.2.4", "10.1.2.5"]) {
      expect(addressClass(address, state.policy.denied)).toBe("closed");
    }
    await expect(state.apply(2, next, [], null, recovery)).rejects.toThrow(/stale/i);
    await expect(state.apply(2, cfgOf([B]), [], "other", recovery)).rejects.toThrow(/stale/i);
    expect(state.policy.allowHosts).toEqual([A]);
  });

  it("keeps a late recovery reservation behind every ordinary policy", async () => {
    const state = newState([]);
    const ordinary = state.reserve(0);
    const initial = state.reserve(0, true);
    await state.apply(0, cfgOf([A]), [], null, initial);
    await state.apply(0, cfgOf([]), [], null, ordinary);
    await expect(state.apply(0, cfgOf([A]), [], null, state.reserve(0, true))).rejects.toThrow(
      /stale/i,
    );
    await expect(
      state.apply(0, cfgOf([]), ["10.1.2.3"], null, state.reserve(0, true)),
    ).rejects.toThrow(/stale/i);
    await state.apply(0, cfgOf([]), [], "parallel", state.reserve(0, true));
    expect(state.policy.allowHosts).toEqual([]);
  });

  it("a lost stop reply leaves both admitted and unseen tags blocked across proxy replacement", async () => {
    const tagsDir = join(dir(), "tags");
    const state = newState([A], { tagsDir });
    const tags = ["admitted", "unseen"];
    await state.apply(0, cfgOf([A]), ["10.0.0.1"], "admitted");
    state.stop(tags);
    const restarted = newState([], { tagsDir });
    for (const tag of tags) {
      await expect(restarted.apply(0, cfgOf([A]), ["10.0.0.1"], tag)).rejects.toThrow(/stopped/);
    }
    expect(restarted.stop(tags)).toEqual(tags);
    expect(restarted.report("unseen").startedAt).toBeNull();
    expect(restarted.policy.digest).toBe(allowDigest(cfgOf([])));
  });

  it("the control socket applies and reports; errors come back as ok:false", async () => {
    const d = dir();
    const path = join(d, "control.sock");
    const state = newState([A], { tagsDir: join(d, "tags") });
    const control = createControlServer(state);
    servers.push(control);
    await new Promise<void>((r) => control.listen(path, r));
    for (const token of [undefined, null, -1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect((await controlRequest(path, { op: "reserve", token })).ok).toBe(false);
      expect((await controlRequest(path, { op: "apply", token, config: cfgOf([B]) })).ok).toBe(
        false,
      );
    }
    expect(state.policy.allowHosts).toEqual([A]);
    const applied = await controlRequest(path, { op: "apply", token: 0, config: cfgOf([A, B]) });
    expect(applied).toEqual({ ok: true, digest: allowDigest(cfgOf([A, B])) });
    expect(await controlRequest(path, { op: "status" })).toEqual({
      ok: true,
      mode: "allowlist",
      hosts: [A, B],
      digest: allowDigest(cfgOf([A, B])),
      fence: 0,
      connections: 0,
    });
    const tagged = await controlRequest(path, {
      op: "apply",
      token: 0,
      config: cfgOf([A]),
      privateHosts: ["10.1.2.3"],
      tag: "cmd-1",
    });
    expect(tagged).toMatchObject({ ok: true, created: true });
    expect(await controlRequest(path, { op: "report", tag: "cmd-1" })).toMatchObject({
      ok: true,
      asks: [],
      privateAccess: [],
    });
    expect((await controlRequest(path, { op: "report", tag: "Bad Tag" })).ok).toBe(false);
    const bad = await controlRequest(path, { op: "apply", token: 0, config: cfgOf(["bad host"]) });
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toMatch(/Invalid allowlist host/);
    expect((await controlRequest(path, { op: "drop" })).ok).toBe(false);
    expect(state.policy.allowHosts).toEqual([A]);
  });

  it("main listens on the control socket with mode 0600 before the proxy ports", async () => {
    const d = dir();
    const controlPath = join(d, "control.sock");
    const started = main({
      PORT: "0",
      SOCKS_PORT: "0",
      TAGS_DIR: join(d, "tags"),
      CONTROL_SOCKET: controlPath,
    });
    try {
      if (!started.http.listening) await new Promise((r) => started.http.once("listening", r));
      const { statSync } = await import("node:fs");
      expect(statSync(controlPath).mode & 0o777).toBe(0o600);
      const r = await controlRequest(controlPath, { op: "apply", token: 0, config: cfgOf([A, C]) });
      expect(r.ok).toBe(true);
      expect(started.state.policy.allowHosts).toEqual([A, C]);
    } finally {
      started.control.close();
      started.socks.close();
      started.http.close();
    }
  });
});
