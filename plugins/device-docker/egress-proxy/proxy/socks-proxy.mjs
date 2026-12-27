// SOCKS5 (no-auth, CONNECT only) and SOCKS4/4a (CONNECT only) egress proxy listener.
import { createServer as createNetServer, isIP } from "node:net";
import { MAX_CONNECTIONS, proxyOptions, splice } from "./options.mjs";
import { changed, connectAny, resolveTarget } from "./resolve.mjs";
import { normalizeHost, privateAdmits, q, Refused } from "./rules.mjs";

// SOCKS5 reply codes (RFC 1928 section 6).
const SOCKS5_OK = 0x00;
const SOCKS5_FAILURE = 0x01;
const SOCKS5_NOT_ALLOWED = 0x02;
const SOCKS5_NET_UNREACHABLE = 0x03;
const SOCKS5_HOST_UNREACHABLE = 0x04;
const SOCKS5_CONN_REFUSED = 0x05;
const SOCKS5_TTL_EXPIRED = 0x06;
const SOCKS5_CMD_UNSUPPORTED = 0x07;
const SOCKS5_ATYP_UNSUPPORTED = 0x08;

/** Handshake must finish within this time and this many bytes. */
const SOCKS_HANDSHAKE_MS = 30_000;
const SOCKS_HANDSHAKE_MAX = 1024;

/** Map a connect error to a SOCKS5 reply code. */
function socks5ConnectCode(e) {
  switch (e?.code) {
    case "ECONNREFUSED":
      return SOCKS5_CONN_REFUSED;
    case "ENETUNREACH":
      return SOCKS5_NET_UNREACHABLE;
    case "EHOSTUNREACH":
      return SOCKS5_HOST_UNREACHABLE;
    case "ETIMEDOUT":
      return SOCKS5_TTL_EXPIRED;
    default:
      return SOCKS5_FAILURE;
  }
}

function socks5CommandName(cmd) {
  if (cmd === 2) return "BIND";
  if (cmd === 3) return "UDP ASSOCIATE";
  return `command ${cmd}`;
}

function reply5(code) {
  // BND.ADDR 0.0.0.0, BND.PORT 0: clients do not use them for CONNECT.
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

function parseSocks4(buf) {
  // VER CMD DSTPORT(2) DSTIP(4) USERID\0 [HOST\0 for SOCKS4a]
  if (buf.length < 9) return { need: true };
  const userEnd = buf.indexOf(0, 8);
  if (userEnd < 0) return { need: true };
  const cmd = buf[1];
  const port = buf.readUInt16BE(2);
  const ip = buf.subarray(4, 8);
  const is4a = ip[0] === 0 && ip[1] === 0 && ip[2] === 0 && ip[3] !== 0;
  if (!is4a) return { kind: "request4", cmd, port, host: [...ip].join("."), used: userEnd + 1 };
  const hostEnd = buf.indexOf(0, userEnd + 1);
  if (hostEnd < 0) return { need: true };
  const host = buf.subarray(userEnd + 1, hostEnd).toString("latin1");
  return { kind: "request4", cmd, port, host, used: hostEnd + 1 };
}

function parseSocks5Greeting(buf) {
  if (buf.length < 2) return { need: true };
  const n = buf[1];
  if (buf.length < 2 + n) return { need: true };
  return { kind: "greeting5", methods: [...buf.subarray(2, 2 + n)], used: 2 + n };
}

function parseSocks5Address(buf, atyp) {
  if (atyp === 0x01) {
    if (buf.length < 10) return { need: true };
    return { host: [...buf.subarray(4, 8)].join("."), end: 8 };
  }
  if (atyp === 0x04) {
    if (buf.length < 22) return { need: true };
    const parts = [];
    for (let i = 4; i < 20; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
    return { host: parts.join(":"), end: 20 };
  }
  if (atyp === 0x03) {
    if (buf.length < 5) return { need: true };
    const end = 5 + buf[4];
    if (buf.length < end + 2) return { need: true };
    return { host: buf.subarray(5, end).toString("latin1"), end };
  }
  return null;
}

function parseSocks5Request(buf) {
  // VER CMD RSV ATYP DST.ADDR DST.PORT
  if (buf.length < 4) return { need: true };
  if (buf[0] !== 5) return { kind: "bad", reason: `bad SOCKS5 request version ${buf[0]}` };
  const cmd = buf[1];
  const atyp = buf[3];
  const addr = parseSocks5Address(buf, atyp);
  if (addr === null) return { kind: "request5", cmd, atyp, used: buf.length };
  if (addr.need) return addr;
  return {
    kind: "request5",
    cmd,
    atyp,
    host: addr.host,
    port: buf.readUInt16BE(addr.end),
    used: addr.end + 2,
  };
}

/**
 * Parse the buffered SOCKS handshake. Returns { need: true } while more bytes are needed, or a
 * parsed step. Only the parts that can be judged from the bytes are decided here.
 */
function parseSocks(buf, stage) {
  if (buf.length < 1) return { need: true };
  if (stage === "greeting") {
    const ver = buf[0];
    if (ver === 5) return parseSocks5Greeting(buf);
    if (ver === 4) return parseSocks4(buf);
    return { kind: "bad", reason: `unknown SOCKS version ${ver}` };
  }
  return parseSocks5Request(buf);
}

// After a refusal: stop parsing, send the reply and keep reading (discarding) until the client
// closes, so unread input cannot turn the close into a reset that loses the reply.
function finishSocks(ctx, bytes) {
  ctx.busy = true;
  ctx.socket.end(bytes);
  ctx.socket.resume();
}

function refuseSocks5(ctx, code, target, reason) {
  ctx.opts.log(`egress refused socks5 ${q(target)}: ${reason}`);
  finishSocks(ctx, reply5(code));
}

function refuseSocks4(ctx, target, reason) {
  ctx.opts.log(`egress refused socks4 ${q(target)}: ${reason}`);
  finishSocks(ctx, Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0]));
}

function denySocks(ctx, version, code, target, reason) {
  if (version === 5) refuseSocks5(ctx, code, target, reason);
  else refuseSocks4(ctx, target, reason);
}

function checkSocksTargetPremises(ctx, host, port) {
  if (port < 1 || port > 65535) return `port ${port} is not allowed.`;
  const isLiteral = isIP(normalizeHost(host)) !== 0;
  if (isLiteral && ctx.opts.state.policy.mode !== "open-public") {
    // a private literal the instance lists is admitted whatever the public network
    if (!privateAdmits(ctx.opts.state.privateHostsOf(null), host, port)) {
      return "IP address destinations are not allowed; send a host name.";
    }
  }
  return null;
}

/** Check, resolve and connect; then reply and splice. */
async function openSocksTarget(ctx, version, host, port, rest) {
  ctx.busy = true;
  ctx.socket.pause();
  const target = `${host}:${port}`;
  const premiseErr = checkSocksTargetPremises(ctx, host, port);
  if (premiseErr !== null) {
    denySocks(ctx, version, SOCKS5_NOT_ALLOWED, target, premiseErr);
    return;
  }
  const entry = ctx.opts.state.admit(host, ctx.socket, ctx.socket, { port });
  let ips;
  try {
    ips = await resolveTarget(host, ctx.opts.check({ port, entry }));
  } catch (e) {
    const status = e instanceof Refused ? e.status : 502;
    denySocks(
      ctx,
      version,
      status === 502 ? SOCKS5_HOST_UNREACHABLE : SOCKS5_NOT_ALLOWED,
      target,
      e.message,
    );
    return;
  }
  if (entry.revoked) return;
  let up;
  try {
    up = await connectAny(ips, port, undefined, ctx.opts.connect);
  } catch (e) {
    denySocks(ctx, version, socks5ConnectCode(e), target, `Cannot connect to ${target}.`);
    return;
  }
  if (ctx.socket.destroyed) {
    up.destroy();
    return;
  }
  if (!ctx.opts.state.keep(entry, up)) {
    up.destroy();
    denySocks(ctx, version, SOCKS5_NOT_ALLOWED, target, changed(normalizeHost(host)).message);
    return;
  }
  ctx.deadline.removeEventListener("abort", ctx.onDeadline);
  ctx.socket.removeAllListeners("data");
  ctx.socket.write(version === 5 ? reply5(SOCKS5_OK) : Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
  if (rest.length > 0) up.write(rest);
  splice(ctx.socket, up);
  ctx.socket.resume();
}

function handleSocksParsedStep(ctx, p) {
  if (p.kind === "greeting5") {
    if (!p.methods.includes(0x00)) {
      ctx.opts.log("egress refused socks5: client offers no supported authentication method");
      finishSocks(ctx, Buffer.from([5, 0xff]));
      return false;
    }
    ctx.socket.write(Buffer.from([5, 0x00]));
    ctx.stage = "request";
    return true;
  }
  if (p.kind === "request4") {
    if (p.cmd !== 1) {
      refuseSocks4(ctx, `${p.host}:${p.port}`, `SOCKS4 command ${p.cmd} is not supported.`);
      return false;
    }
    void openSocksTarget(ctx, 4, p.host, p.port, ctx.buf);
    return false;
  }
  if (p.atyp !== 0x01 && p.atyp !== 0x03 && p.atyp !== 0x04) {
    refuseSocks5(ctx, SOCKS5_ATYP_UNSUPPORTED, "?", `address type ${p.atyp} is not supported.`);
    return false;
  }
  if (p.cmd !== 1) {
    refuseSocks5(
      ctx,
      SOCKS5_CMD_UNSUPPORTED,
      `${p.host}:${p.port}`,
      `${socks5CommandName(p.cmd)} is not supported; only CONNECT.`,
    );
    return false;
  }
  void openSocksTarget(ctx, 5, p.host, p.port, ctx.buf);
  return false;
}

function processSocksStep(ctx) {
  while (!ctx.busy) {
    const p = parseSocks(ctx.buf, ctx.stage);
    if (p.need) {
      if (ctx.buf.length > SOCKS_HANDSHAKE_MAX) {
        ctx.opts.log("egress refused socks: handshake too long");
        ctx.socket.destroy();
      }
      return;
    }
    if (p.kind === "bad") {
      ctx.opts.log(`egress refused socks: ${p.reason}`);
      ctx.socket.destroy();
      return;
    }
    ctx.buf = ctx.buf.subarray(p.used);
    if (!handleSocksParsedStep(ctx, p)) return;
  }
}

function handleSocksConnection(opts, handshakeMs, socket) {
  // Absolute deadline: the handshake (and any refusal reply) must be over by then, or the
  // socket is destroyed. Removed only once a tunnel is up. Plugins use no timers.
  const deadline = AbortSignal.timeout(handshakeMs);
  const ctx = {
    opts,
    socket,
    deadline,
    buf: Buffer.alloc(0),
    stage: "greeting",
    busy: false,
    onDeadline: () => {
      if (!ctx.busy) opts.log("egress refused socks: handshake timed out");
      socket.destroy();
    },
  };
  deadline.addEventListener("abort", ctx.onDeadline, { once: true });
  socket.once("close", () => deadline.removeEventListener("abort", ctx.onDeadline));
  socket.on("error", () => socket.destroy());
  // The client gave up during the handshake: nothing left to answer.
  socket.on("end", () => {
    if (!ctx.busy) socket.destroy();
  });
  socket.on("data", (chunk) => {
    // After a refusal (or while a target is being opened) input is discarded, never buffered.
    if (ctx.busy) return;
    ctx.buf = Buffer.concat([ctx.buf, chunk]);
    processSocksStep(ctx);
  });
}

/**
 * Create the SOCKS listener (not listening): SOCKS5 with no authentication and CONNECT only, and
 * SOCKS4a CONNECT. Same host and resolved-address checks as the HTTP proxy for the mode; any port.
 * IP literals (SOCKS5 ATYP IPv4 / IPv6, plain SOCKS4) are only allowed in open-public mode, when
 * public.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; testHosts?: Record<string, string>; lookup?: (h: string) => Promise<{ address: string }[]>; encryptedDns?: { resolve(name: string): Promise<string[]> }; log?: (msg: string) => void; handshakeMs?: number }} cfg
 */
export function createSocksProxy(cfg) {
  const opts = proxyOptions(cfg);
  const handshakeMs = cfg.handshakeMs ?? SOCKS_HANDSHAKE_MS;
  // Half-open both ways: a client that shuts down its write side (nc on end of input) still gets
  // the rest of the response.
  const server = createNetServer({ allowHalfOpen: true }, (socket) =>
    handleSocksConnection(opts, handshakeMs, socket),
  );
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}
