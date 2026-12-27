// HTTP proxy listener: absolute-URL forwarding, CONNECT tunnels, and /healthz.
import { createServer, request as httpRequest } from "node:http";
import { MAX_CONNECTIONS, proxyOptions, splice } from "./options.mjs";
import { CHANGED_REFUSAL, changed, connectAny, resolveTarget } from "./resolve.mjs";
import { normalizeHost, operationTag, q, REFUSAL_REASONS, Refused } from "./rules.mjs";

// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Drop hop-by-hop headers (including those listed in Connection). */
function forwardHeaders(headers) {
  const listed = String(headers.connection ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(k) && !listed.includes(k) && v !== undefined) out[k] = v;
  }
  return out;
}

/** `host:port` (also `[v6]:port`) -> [host, port]. */
function splitHostPort(s) {
  const m = String(s).match(/^\[?([^\]]*?)\]?:(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? [m[1], port] : null;
}

function connectReasonPhrase(status, why) {
  if (why !== undefined) return why;
  if (status === 403) return "Forbidden";
  if (status === 400) return "Bad Request";
  return "Bad Gateway";
}

/**
 * Answers a refusal: its reason (one of REFUSAL_REASONS) is the status phrase, which the device
 * sandbox's clients classify.
 */
function refuseHttp(opts, res, e, target) {
  const status = e instanceof Refused ? e.status : 502;
  const msg = e instanceof Refused ? e.message : "Upstream connection failed.";
  const reason = e instanceof Refused ? e.reason : undefined;
  opts.log(`egress refused http ${q(target)}: ${msg}`);
  if (!res.headersSent) {
    const head = { "content-type": "text/plain", connection: "close" };
    if (reason !== undefined) res.writeHead(status, reason, head);
    else res.writeHead(status, head);
  }
  res.end(`${msg}\n`);
}

function parseProxyHttpUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Refused(400, "This is an HTTP proxy: request an absolute http:// URL.");
  }
  if (url.protocol !== "http:") {
    throw new Refused(400, "Only http:// URLs can be proxied; use CONNECT for https.");
  }
  return url;
}

async function handleHttpRequest(opts, req, res) {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    return;
  }
  let url;
  try {
    url = parseProxyHttpUrl(req.url);
  } catch (e) {
    refuseHttp(opts, res, e, req.url);
    return;
  }
  const port = url.port === "" ? 80 : Number(url.port);
  // registered before resolution: a list change closes it whatever stage it is in
  const tag = operationTag(req.headers["proxy-authorization"]);
  const entry = opts.state.admit(url.hostname, req.socket, res, { tag, port });
  let sock;
  try {
    const ips = await resolveTarget(url.hostname, opts.check({ tag, port, entry }));
    if (entry.revoked) throw changed(normalizeHost(url.hostname));
    sock = await connectAny(ips, port, undefined, opts.connect).catch(() => {
      throw new Refused(502, `Cannot connect to ${url.host}.`);
    });
  } catch (e) {
    refuseHttp(opts, res, e, url.host);
    return;
  }
  if (!opts.state.keep(entry, sock)) {
    sock.destroy();
    refuseHttp(opts, res, changed(normalizeHost(url.hostname)), url.host);
    return;
  }
  const headers = forwardHeaders(req.headers);
  headers.host = url.host;
  // One upstream connection per request (no pool, never reused for another host).
  headers.connection = "close";
  const up = httpRequest({
    createConnection: () => sock,
    method: req.method,
    path: `${url.pathname}${url.search}`,
    headers,
    setHost: false,
  });
  up.on("response", (r) => {
    res.writeHead(r.statusCode ?? 502, forwardHeaders(r.headers));
    r.pipe(res);
  });
  up.on("error", (e) => refuseHttp(opts, res, e, url.host));
  req.on("aborted", () => up.destroy());
  // the client went away (also after its request body was complete): drop the upstream too
  res.once("close", () => sock.destroy());
  req.pipe(up);
}

function failConnect(opts, reqUrl, socket, status, msg, why) {
  opts.log(`egress refused connect ${q(reqUrl)}: ${msg}`);
  const reason = connectReasonPhrase(status, why);
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${msg}\n`,
  );
}

async function handleConnectRequest(opts, req, socket, head) {
  socket.on("error", () => socket.destroy());
  const hp = splitHostPort(req.url);
  if (hp === null) {
    failConnect(opts, req.url, socket, 400, "CONNECT needs host:port.");
    return;
  }
  const [host, port] = hp;
  const tag = operationTag(req.headers["proxy-authorization"]);
  const entry = opts.state.admit(host, socket, socket, { tag, port });
  let ips;
  try {
    ips = await resolveTarget(host, opts.check({ tag, port, entry }));
  } catch (e) {
    if (e instanceof Refused) failConnect(opts, req.url, socket, e.status, e.message, e.reason);
    else failConnect(opts, req.url, socket, 502, "Failed.");
    return;
  }
  if (entry.revoked) return;
  let up;
  try {
    up = await connectAny(ips, port, undefined, opts.connect);
  } catch {
    failConnect(opts, req.url, socket, 502, `Cannot connect to ${host}:${port}.`);
    return;
  }
  if (!opts.state.keep(entry, up)) {
    up.destroy();
    failConnect(
      opts,
      req.url,
      socket,
      403,
      CHANGED_REFUSAL(normalizeHost(host)),
      REFUSAL_REASONS.offList,
    );
    return;
  }
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) up.write(head);
  splice(socket, up);
}

/**
 * Create the HTTP proxy server (not listening): absolute-URL HTTP forwarding, CONNECT tunnels and
 * GET /healthz. Both modes allow any port 1-65535.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; deniedCidrs?: string[]; testHosts?: Record<string, string>; lookup?: (h: string) => Promise<{ address: string }[]>; encryptedDns?: { resolve(name: string): Promise<string[]> }; log?: (msg: string) => void }} cfg
 */
export function createEgressProxy(cfg) {
  const opts = proxyOptions(cfg);
  const server = createServer((req, res) => void handleHttpRequest(opts, req, res));
  server.on("connect", (req, socket, head) => void handleConnectRequest(opts, req, socket, head));
  server.on("clientError", (_e, socket) => socket.destroy());
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}
