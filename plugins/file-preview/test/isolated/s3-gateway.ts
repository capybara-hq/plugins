import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestS3 } from "@capybara-hq/testing";

/** The hostname the isolated object store reaches S3 at (mapped to the gateway by `net`). */
const HOST = "storage.file-preview.test";

/** A self-signed certificate (P-256, one day) for `host`. */
function selfSigned(host: string): { cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), "s3-gateway-"));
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
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}`,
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
 * An HTTPS front for a plain-http test S3 on a random port of 127.0.0.1. The isolated object
 * store reaches S3 only over https through `net`, so it gets `https://storage.file-preview.test`
 * mapped here, with the front's certificate as the test CA. Requests pass through unchanged (the
 * Host header is part of the SigV4 signature). Presigned uploads from the test process go to
 * `publicEndpoint`, the plain endpoint.
 */
export async function startS3Gateway(s3: Omit<TestS3, "stop">) {
  const { cert, key } = selfSigned(HOST);
  const server = createServer({ cert, key }, (req, res) => {
    const upstream = request(
      s3.endpoint,
      { method: req.method, path: req.url ?? "/", headers: req.headers },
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
    net: { hosts: { [`${HOST}:443`]: { address: "127.0.0.1", port } }, ca: cert },
    storage: {
      isolated: true as const,
      s3: { ...s3, endpoint: `https://${HOST}` },
      publicEndpoint: s3.endpoint,
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
