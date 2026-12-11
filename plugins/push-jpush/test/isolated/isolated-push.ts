import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  fakeExtensionDir,
  kernelDb,
  login,
  waitFor,
} from "@capybara-hq/testing";
import {
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
} from "@capybara-hq/testing/isolation";

// The isolated push test's helpers (a copy in each push plugin: a plugin's tests import nothing
// outside the plugin). A TLS fake standing in for the vendor's reviewed origins, which the net
// seam maps to its random port, and one push made through the public API.

/** One request the fake received. */
export interface VendorRequest {
  host: string | undefined;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** The fake's answer to a request. */
export interface VendorAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface VendorFake {
  port: number;
  /** The fake's self-signed certificate: the net seam's test CA. */
  cert: string;
  requests: VendorRequest[];
  close(): Promise<void>;
}

/**
 * An HTTPS fake (HTTP/2, HTTP/1.1 allowed) with a self-signed certificate for `hosts`, on a random
 * port of 127.0.0.1; `answer` decides each response.
 */
export async function startVendorFake(
  hosts: string[],
  answer: (req: VendorRequest) => VendorAnswer,
): Promise<VendorFake> {
  const dir = mkdtempSync(join(tmpdir(), "vendor-fake-"));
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
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    key = readFileSync(join(dir, "key.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const requests: VendorRequest[] = [];
  const server = createSecureServer({ cert, key, allowHTTP1: true }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const authority = req.headers[":authority"] ?? req.headers.host;
      const request: VendorRequest = {
        host: typeof authority === "string" ? authority : undefined,
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(request);
      const a = answer(request);
      res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
      res.end(a.body ?? "{}");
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

const NOTIFIER = "isolation-trigger-source";

/**
 * Starts the push plugin and the testing package's `isolation-trigger-source` on the isolated tier
 * (`pushProviderFixture` for the push plugin, `net` mapping each `origins` host on 443 to the fake),
 * then, through the public HTTP API only, signs in, creates an org, enables the notifier, waits
 * until the public meta lists the provider for the app id, registers a device and posts an inbox
 * item with the notifier's UI action: the kernel's push fanout and delivery jobs send it. Resolves once `delivered()` holds; the kernel is closed either way.
 */
export async function pushThroughPublicApi(opts: {
  stack: IsolationStack;
  work: string;
  pluginDir: string;
  plugin: string;
  /** Reviewed hostnames the vendor uses, each mapped on port 443 to the fake. */
  origins: string[];
  fake: VendorFake;
  /** The plugin's deployment config (secrets included: the kernel's push broker holds them). */
  config: Record<string, unknown>;
  device: { platform: "ios" | "android"; appId: string; token: string };
  delivered: () => boolean;
}): Promise<void> {
  const archives = await Promise.all(
    [opts.pluginDir, fakeExtensionDir(NOTIFIER)].map((dir) => packPluginArchive(dir, opts.work)),
  );
  const kernel = await startIsolatedTestKernel({
    stack: opts.stack,
    extensions: archives.map((a) => a.file),
    admission: { [opts.plugin]: { pushProviderFixture: true } },
    net: {
      hosts: Object.fromEntries(
        opts.origins.map((host) => [`${host}:443`, { address: "127.0.0.1", port: opts.fake.port }]),
      ),
      ca: opts.fake.cert,
    },
    config: {
      roles: ["api", "worker"],
      // the push origin; the inbox title goes into the notification
      http: { port: 0, publicUrl: "https://cap.example" },
      push: { previews: "titles" },
      extensionConfig: { [opts.plugin]: opts.config },
    },
  });
  try {
    const raw = createDb(kernel.db.config.url, 2);
    try {
      await createLocalAccount(kernelDb(raw), "pusher");
    } finally {
      await raw.destroy();
    }
    const req = await login(kernel, "pusher");
    const orgId = await createOrg(req, "Push");
    await enableOrgExtension(req, orgId, NOTIFIER);
    // the provider answers apps() from its isolated deployment lane, which starts on first use:
    // the public meta lists the app id once it does (no sleep, no retried registration)
    await waitFor(
      async () => {
        const meta = await req({ method: "GET", url: "/api/v1/meta" });
        const covered = (
          meta.json() as { features?: { push?: { appId: string; providers: string[] }[] } }
        ).features?.push;
        return covered?.some(
          (c) => c.appId === opts.device.appId && c.providers.includes(opts.plugin),
        );
      },
      60_000,
      "the public meta listing the push provider's app id",
    );
    const registered = await req({
      method: "POST",
      url: "/api/v1/me/push-registrations",
      payload: {
        platform: opts.device.platform,
        appId: opts.device.appId,
        provider: opts.plugin,
        token: opts.device.token,
        locale: "en",
        deviceName: "Phone",
      },
    });
    if (registered.statusCode !== 201) {
      throw new Error(`device registration answered ${registered.statusCode}: ${registered.body}`);
    }
    const posted = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/actions/${NOTIFIER}/notify`,
      payload: { actionId: "ping", payload: { nonce: "1", title: "Hello" }, locale: "en" },
    });
    if (posted.statusCode !== 200) {
      throw new Error(`the notifier's UI action answered ${posted.statusCode}: ${posted.body}`);
    }
    await waitFor(async () => opts.delivered(), 90_000, "the push delivery at the vendor fake");
  } finally {
    await kernel.close();
  }
}
