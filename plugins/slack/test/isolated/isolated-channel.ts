import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "@capybara-hq/testing";
import type { IsolatedReplica } from "@capybara-hq/testing/isolation";

// The isolated channel tests' helpers (a copy in each channel plugin: a plugin's tests import
// nothing outside the plugin). An HTTPS front that stands in for the vendor's reviewed hostnames
// (the net seam maps them to it) in front of the testing package's plain-http fake, a signed-in
// HTTP client for one isolated replica, the scripted model imported as a super admin would, and
// a raw Redis command to hold the kernel's inbound enqueue.

/** One request the front received. */
export interface FrontRequest {
  host: string;
  method: string;
  path: string;
  /** The client's TCP port: the replica process that sent it (`pidOwningLocalPort`). */
  peerPort: number;
}

export interface TlsFront {
  port: number;
  /** The front's self-signed certificate: the net seam's test CA. */
  cert: string;
  requests: FrontRequest[];
  /** Peer ports of the requests still in flight whose path matches `pattern`. */
  inflightPeerPorts(pattern: RegExp): number[];
  /** The net seam's `hosts`: every routed hostname on 443, mapped to the front. */
  seamHosts(): Record<string, { address: string; port: number }>;
  close(): Promise<void>;
}

function selfSigned(hosts: string[]): { cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), "tls-front-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${hosts[0]}`,
        "-addext",
        `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}`,
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return {
      cert: readFileSync(join(dir, "cert.pem"), "utf8"),
      key: readFileSync(join(dir, "key.pem"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An HTTPS reverse proxy (HTTP/1.1) on a random port of 127.0.0.1 with a self-signed certificate
 * for every routed hostname: it forwards each request, by its Host header, to that hostname's
 * plain-http upstream (`http://127.0.0.1:<port>`) and streams the answer back. The isolated kernel
 * reaches mapped hosts only over https, so the fakes sit behind it.
 */
export async function startTlsFront(routes: Record<string, string>): Promise<TlsFront> {
  const hosts = Object.keys(routes);
  const { cert, key } = selfSigned(hosts);
  const requests: FrontRequest[] = [];
  const inflight = new Map<object, { path: string; peerPort: number }>();
  const server = createServer({ cert, key }, (req, res) => {
    const host = String(req.headers.host ?? "").replace(/:443$/, "");
    const path = req.url ?? "/";
    const peerPort = req.socket.remotePort ?? 0;
    requests.push({ host, method: req.method ?? "GET", path, peerPort });
    const upstreamOrigin = routes[host];
    if (upstreamOrigin === undefined) {
      req.resume();
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no route");
      return;
    }
    const token = {};
    inflight.set(token, { path, peerPort });
    res.on("close", () => inflight.delete(token));
    const target = new URL(path, upstreamOrigin);
    const upstream = httpRequest(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    cert,
    requests,
    inflightPeerPorts: (pattern) =>
      [...inflight.values()].filter((r) => pattern.test(r.path)).map((r) => r.peerPort),
    seamHosts: () =>
      Object.fromEntries(hosts.map((h) => [`${h}:443`, { address: "127.0.0.1", port }])),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** One answer of {@link ReplicaClient}. */
export interface ClientResponse {
  status: number;
  body: string;
  json: Record<string, unknown>;
}

/** A signed-in user's HTTP client on isolated replicas (cookies kept, the CSRF header sent). */
export class ReplicaClient {
  constructor(
    private readonly replica: Pick<IsolatedReplica, "request">,
    private readonly jar = new Map<string, string>(),
    /** Every response body, for the canary checks (shared with the clients `via` makes). */
    readonly bodies: string[] = [],
  ) {}

  /** The same session on another replica (sessions live in the shared database). */
  via(replica: Pick<IsolatedReplica, "request">): ReplicaClient {
    return new ReplicaClient(replica, this.jar, this.bodies);
  }

  async call(
    method: string,
    path: string,
    body?: unknown,
    raw?: { contentType: string; bytes: Uint8Array },
  ): Promise<ClientResponse> {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await this.replica.request(path, {
      method,
      headers: {
        "x-capybara-csrf": "1",
        ...(cookie !== "" && { cookie }),
        ...(raw !== undefined && { "content-type": raw.contentType }),
        ...(raw === undefined && body !== undefined && { "content-type": "application/json" }),
      },
      ...(raw !== undefined && { body: raw.bytes }),
      ...(raw === undefined && body !== undefined && { body: JSON.stringify(body) }),
    });
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0] ?? "";
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value === "" || /max-age=0/i.test(c)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    this.bodies.push(text);
    let json: Record<string, unknown> = {};
    try {
      json = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      // not JSON
    }
    return { status: res.status, body: text, json };
  }

  async login(login: string, password: string): Promise<void> {
    const res = await this.call("POST", "/api/v1/auth/login", { login, password });
    if (res.status !== 200) throw new Error(`login ${login} answered ${res.status}: ${res.body}`);
  }
}

/**
 * The published `@capybara-hq/plugin-model-fake` as its npm tarball (`package/` + the installed
 * files: the package is already in the packed layout, so the plugin packer would refuse it).
 */
export async function modelFakeArchive(packageDir: string): Promise<Uint8Array> {
  const work = await mkdtemp(join(tmpdir(), "model-fake-tgz-"));
  try {
    await cp(packageDir, join(work, "package"), { recursive: true, dereference: true });
    const out = join(work, "model-fake.tgz");
    execFileSync("tar", ["-czf", out, "-C", work, "package"], {
      stdio: "ignore",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    return new Uint8Array(await readFile(out));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

interface ImportReview {
  reviewHash: string;
  extension?: { revision?: { hash: string; acknowledge: string[] } };
}

/**
 * Imports the scripted model as a super admin would (`admin` is a super admin and an admin of
 * `orgId`): upload, review at scope `all`, confirm with the full-access acknowledgement the review
 * asks for (a model provider runs only in the kernel process, never isolated). Resolves once the
 * org has it switched on and `fake-1` is selectable on every replica in `replicas`, so an agent
 * run claimed by either worker finds it.
 */
export async function importModelFake(
  admin: ReplicaClient,
  orgId: string,
  archive: Uint8Array,
  replicas: readonly Pick<IsolatedReplica, "request">[],
): Promise<void> {
  const prepared = await admin.call("POST", "/api/v1/admin/catalog/import/file", undefined, {
    contentType: "application/octet-stream",
    bytes: archive,
  });
  if (prepared.status !== 200 && prepared.status !== 201) {
    throw new Error(`importing model-fake answered ${prepared.status}: ${prepared.body}`);
  }
  const stagingId = prepared.json.stagingId as string;
  const staged = await admin.call("GET", `/api/v1/admin/catalog/imports/${stagingId}?scope=all`);
  if (staged.status !== 200) {
    throw new Error(`the model-fake review answered ${staged.status}: ${staged.body}`);
  }
  const review = ((staged.json.review as ImportReview | undefined) ??
    staged.json) as unknown as ImportReview;
  const revision = review.extension?.revision;
  const confirmed = await admin.call("POST", `/api/v1/admin/catalog/imports/${stagingId}/confirm`, {
    reviewHash: review.reviewHash,
    scope: "all",
    ...(revision !== undefined &&
      revision.acknowledge.length > 0 && {
        fullAccessAcknowledgement: { reviewHash: revision.hash, realms: revision.acknowledge },
      }),
  });
  if (confirmed.status !== 201) {
    throw new Error(`confirming model-fake answered ${confirmed.status}: ${confirmed.body}`);
  }
  await waitFor(
    async () => {
      const list = await admin.call("GET", `/api/v1/orgs/${orgId}/extensions`);
      const entry = (
        list.json.extensions as { plugin: string; enabled: boolean; available: boolean }[]
      ).find((e) => e.plugin === "model-fake");
      if (entry?.enabled) return true;
      if (!entry?.available) return false;
      const on = await admin.call("PUT", `/api/v1/orgs/${orgId}/extensions/model-fake`, {
        enabled: true,
      });
      return on.status === 200;
    },
    60_000,
    "model-fake switched on in the org",
  );
  for (const replica of replicas) {
    const viaReplica = admin.via(replica);
    await waitFor(
      async () => {
        const models = await viaReplica.call("GET", `/api/v1/orgs/${orgId}/models`);
        return (
          models.json.providers as { provider: string; models: { id: string }[] }[] | undefined
        )?.some((p) => p.provider === "model-fake" && p.models.some((m) => m.id === "fake-1"));
      },
      60_000,
      "model-fake's fake-1 selectable on every replica",
    );
  }
}

/**
 * Sends one command to the Redis at `url` over a short-lived RESP connection and resolves with
 * the first reply line. Used for `CLIENT PAUSE <ms> WRITE`: it holds every client's writes, and so
 * the kernel's inbound dedupe and enqueue (what `onEvent` awaits), while reads go on.
 */
export async function redisCommand(url: string, args: string[]): Promise<string> {
  const u = new URL(url);
  const frame = (parts: string[]) =>
    `*${parts.length}\r\n${parts.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join("")}`;
  const commands = [
    ...(u.password !== "" ? [frame(["AUTH", decodeURIComponent(u.password)])] : []),
    frame(args),
  ];
  return new Promise((resolve, reject) => {
    const socket = connect(Number(u.port || 6379), u.hostname);
    let buffer = "";
    let replies = 0;
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(commands.join("")));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf("\r\n");
      while (end !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        replies += 1;
        if (line.startsWith("-")) {
          socket.destroy();
          reject(new Error(`redis ${args[0]}: ${line}`));
          return;
        }
        if (replies === commands.length) {
          socket.end();
          resolve(line);
          return;
        }
        end = buffer.indexOf("\r\n");
      }
    });
    socket.on("error", reject);
  });
}
