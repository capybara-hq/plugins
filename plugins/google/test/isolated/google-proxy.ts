import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Google's hostnames the reviewed identity policy and the setup checks use. */
export const GOOGLE_HOSTS = ["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"];

/** One request the proxy forwarded (no body: it carries the client secret and the code). */
export interface ProxiedRequest {
  host: string | undefined;
  method: string;
  path: string;
  /** The form parameter names of a form body (values never recorded). */
  formParams: string[];
}

export interface GoogleProxy {
  port: number;
  /** The proxy's self-signed certificate: the net seam's test CA. */
  cert: string;
  requests: ProxiedRequest[];
  close(): Promise<void>;
}

/** Google path -> the fake OIDC provider's path (`www.googleapis.com/oauth2/v3/certs` is its JWKS). */
function fakePath(host: string | undefined, path: string): string | undefined {
  if (host === "oauth2.googleapis.com" && path === "/token") return "/token";
  if (host === "www.googleapis.com" && path === "/oauth2/v3/certs") return "/jwks";
  if (host === "accounts.google.com" && path === "/.well-known/openid-configuration") return path;
  return undefined;
}

/**
 * An HTTPS front (HTTP/2, HTTP/1.1 allowed) for Google's hostnames, with a self-signed certificate
 * for them, on a random port of 127.0.0.1: it forwards Google's token, JWKS and discovery paths to
 * the plain-http fake OIDC provider at `fakeBase` and answers 404 to anything else. The isolated
 * kernel reaches mapped hosts only over https, so the fake sits behind it.
 */
export async function startGoogleProxy(fakeBase: string): Promise<GoogleProxy> {
  const dir = mkdtempSync(join(tmpdir(), "google-proxy-"));
  let cert: string;
  let key: string;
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
        `/CN=${GOOGLE_HOSTS[0]}`,
        "-addext",
        `subjectAltName=${GOOGLE_HOSTS.map((h) => `DNS:${h}`).join(",")}`,
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    key = readFileSync(join(dir, "key.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const requests: ProxiedRequest[] = [];
  const server = createSecureServer({ cert, key, allowHTTP1: true }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const authority = req.headers[":authority"] ?? req.headers.host;
        const host = typeof authority === "string" ? authority.replace(/:443$/, "") : undefined;
        const url = new URL(req.url, "https://placeholder");
        const body = Buffer.concat(chunks);
        const contentType = String(req.headers["content-type"] ?? "");
        requests.push({
          host,
          method: req.method,
          path: url.pathname,
          formParams: contentType.startsWith("application/x-www-form-urlencoded")
            ? [...new URLSearchParams(body.toString("utf8")).keys()]
            : [],
        });
        const target = fakePath(host, url.pathname);
        if (target === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end('{"error":"not_found"}');
          return;
        }
        const headers: Record<string, string> = {};
        for (const name of ["content-type", "accept", "authorization"]) {
          const v = req.headers[name];
          if (typeof v === "string") headers[name] = v;
        }
        const answer = await fetch(`${fakeBase}${target}${url.search}`, {
          method: req.method,
          headers,
          ...(req.method !== "GET" && req.method !== "HEAD" && { body }),
          redirect: "manual",
        });
        const text = await answer.text();
        res.writeHead(answer.status, {
          "content-type": answer.headers.get("content-type") ?? "application/json",
        });
        res.end(text);
      })().catch(() => {
        res.writeHead(502);
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    cert,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
