import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConversationEvent,
  eventsOf,
  type KernelRequest,
  type KernelSchemaDb,
  postMessage,
  waitFor,
} from "@capybara-hq/testing";

// The isolated connector tests' helpers (a copy in each plugin that needs them: a plugin's tests
// import nothing outside the plugin). A TLS front that stands in for remote services under their
// public hostnames (the net seam maps those names to it), and the scripted model imported the way
// a super admin imports any trusted plugin, so an agent run can call the isolated plugin's tools.

/** One request the front received (header names lowercased). */
export interface FrontRequest {
  host: string;
  method: string;
  /** The path and the query string. */
  path: string;
  headers: IncomingHttpHeaders;
}

/** Where the front sends one hostname's requests. */
export interface FrontRoute {
  /** The plain-http origin of the local fake (`http://127.0.0.1:<port>`). */
  upstream: string;
  /**
   * When given and false for a request (its headers, and its path with the query string), the front
   * answers 401 itself (a bearer check).
   */
  authorize?: (headers: IncomingHttpHeaders, path: string) => boolean;
}

export interface TlsFront {
  port: number;
  /** The front's self-signed certificate: the net seam's test CA. */
  cert: string;
  requests: FrontRequest[];
  /** The net seam's `hosts`: every routed hostname on 443, mapped to the front. */
  seamHosts(): Record<string, { address: string; port: number }>;
  close(): Promise<void>;
}

/** A self-signed certificate (P-256, one day) for `hosts`. */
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
 * plain-http fake and streams the answer back (Server-Sent Events included). The isolated kernel
 * reaches mapped hosts only over https, so the fakes sit behind it.
 */
export async function startTlsFront(routes: Record<string, FrontRoute>): Promise<TlsFront> {
  const hosts = Object.keys(routes);
  const { cert, key } = selfSigned(hosts);
  const requests: FrontRequest[] = [];
  const server = createServer({ cert, key }, (req, res) => {
    const host = String(req.headers.host ?? "").replace(/:443$/, "");
    const route = routes[host];
    requests.push({
      host,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
    });
    if (route === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no route");
      return;
    }
    if (route.authorize !== undefined && !route.authorize(req.headers, req.url ?? "/")) {
      req.resume();
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
      res.end('{"error":"invalid_token"}');
      return;
    }
    const target = new URL(req.url ?? "/", route.upstream);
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
    seamHosts: () =>
      Object.fromEntries(hosts.map((h) => [`${h}:443`, { address: "127.0.0.1", port }])),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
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
 * Imports the scripted model as a super admin would (`admin`): upload, review at scope `all`, and
 * confirm with the full-access acknowledgement the review asks for (a model provider runs only in
 * the kernel process, never isolated). The kernel activates it without a restart; resolves once
 * `orgId` (where `owner` is an org admin) has it switched on and its model `fake-1` selectable.
 */
export async function importModelFake(
  admin: KernelRequest,
  owner: KernelRequest,
  orgId: string,
  archive: Uint8Array,
): Promise<void> {
  const prepared = await admin({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(archive),
  });
  if (prepared.statusCode !== 200 && prepared.statusCode !== 201) {
    throw new Error(`importing model-fake answered ${prepared.statusCode}: ${prepared.body}`);
  }
  const { stagingId } = prepared.json() as { stagingId: string };
  const staged = await admin({
    method: "GET",
    url: `/api/v1/admin/catalog/imports/${stagingId}?scope=all`,
  });
  if (staged.statusCode !== 200) {
    throw new Error(
      `the model-fake review at scope all answered ${staged.statusCode}: ${staged.body}`,
    );
  }
  const body = staged.json() as { review?: ImportReview } & ImportReview;
  const review = body.review ?? body;
  const revision = review.extension?.revision;
  const confirmed = await admin({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: {
      reviewHash: review.reviewHash,
      scope: "all",
      ...(revision !== undefined &&
        revision.acknowledge.length > 0 && {
          fullAccessAcknowledgement: { reviewHash: revision.hash, realms: revision.acknowledge },
        }),
    },
  });
  if (confirmed.statusCode !== 201) {
    throw new Error(`confirming model-fake answered ${confirmed.statusCode}: ${confirmed.body}`);
  }
  // the import activates it on this replica; the org's extension list shows it once it serves
  await waitFor(
    async () => {
      const list = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
      const entry = (
        list.json() as { extensions: { plugin: string; enabled: boolean; available: boolean }[] }
      ).extensions.find((e) => e.plugin === "model-fake");
      if (entry?.enabled) return true;
      if (!entry?.available) return false;
      const on = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/model-fake`,
        payload: { enabled: true },
      });
      return on.statusCode === 200;
    },
    60_000,
    "model-fake switched on in the org",
  );
  // and its model selectable (the provider's model list read once it serves)
  await waitFor(
    async () => {
      const models = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/models` });
      return (
        models.json() as { providers?: { provider: string; models: { id: string }[] }[] }
      ).providers?.some(
        (p) => p.provider === "model-fake" && p.models.some((m) => m.id === "fake-1"),
      );
    },
    60_000,
    "model-fake's fake-1 selectable in the org",
  );
}

export type ToolResultPayload = { toolKey: string; content: unknown; isError: boolean };

/** The text of a tool result's content (a string, or text blocks). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((b) => (b as { text?: string }).text ?? "").join("");
  return JSON.stringify(content);
}

/**
 * Asks model-fake to call `key` with `input` (its `tool:<key>:<json>` script) as the `n`-th run of
 * the conversation, approves each call the policy asks about, and returns the run's last result of
 * that tool.
 */
export async function runTool(
  req: KernelRequest,
  db: KernelSchemaDb,
  orgId: string,
  convId: string,
  n: number,
  key: string,
  input: unknown,
): Promise<ToolResultPayload> {
  const decided = new Set(
    (await eventsOf(db, convId))
      .filter((e) => e.type === "approval_requested")
      .map((e) => (e.payload as { approvalId: string }).approvalId),
  );
  const resultsBefore = (await eventsOf(db, convId)).filter(isResultOf(key)).length;
  await postMessage(req, orgId, convId, `tool:${key}:${JSON.stringify(input)}`);
  // wait for the run's end, approving what it asks on the way (state, not time)
  const events = await waitFor(
    async () => {
      const all = await eventsOf(db, convId);
      for (const e of all) {
        if (e.type !== "approval_requested") continue;
        const { approvalId } = e.payload as { approvalId: string };
        if (decided.has(approvalId)) continue;
        decided.add(approvalId);
        const answer = await req({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "approve", scope: "once" },
        });
        if (answer.statusCode !== 200) {
          throw new Error(`approving ${key} answered ${answer.statusCode}: ${answer.body}`);
        }
      }
      const terminal = all.filter((e) =>
        ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return terminal.length >= n ? all : undefined;
    },
    120_000,
    `run ${n} calling ${key}`,
  );
  const results = events.filter(isResultOf(key));
  const result = results.length > resultsBefore ? results.at(-1) : undefined;
  if (result === undefined) {
    const last = events.filter((e) => e.type.startsWith("run_")).at(-1);
    throw new Error(`no ${key} result; the run ended with ${JSON.stringify(last)}`);
  }
  return result.payload as ToolResultPayload;
}

const isResultOf =
  (key: string) =>
  (e: ConversationEvent): boolean =>
    e.type === "tool_result" && (e.payload as { toolKey?: string }).toolKey === key;
