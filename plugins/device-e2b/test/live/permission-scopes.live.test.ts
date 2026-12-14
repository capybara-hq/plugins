import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { DeviceProvider, OperationRules, SandboxHandle } from "@capybara-hq/plugin-sdk";
import { runDeviceProviderConformance } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createE2BApi, type E2BApi } from "../../src/e2b-api.js";
import { createE2BSandbox, DeploymentConfig, providerConfig } from "../../src/index.js";
import { PRIVATE_ADDRESS_REFUSAL } from "../../src/provider.js";
import { instanceRules, limits, newExecTag } from "../call-shapes.js";
import { historyDatabase } from "../database.js";

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };

/**
 * `device-provider@2` on a real E2B template: `pnpm exec vitest run
 * plugins/device-e2b/test/live/permission-scopes.live.test.ts`
 *
 * - Runs only when `CAPYBARA_TEST_E2B_API_KEY` is set (from the outer environment; nothing here
 *   reads a credential file or prints the key). `CAPYBARA_TEST_E2B_TEMPLATE` picks the template
 *   (unset: the alias built from this plugin's published image). Optional
 *   `CAPYBARA_TEST_E2B_API_URL` / `CAPYBARA_TEST_E2B_DOMAIN`.
 * - Every case of the shared conformance suite makes its own VM and removes it again; the file
 *   removes every VM it named in `afterAll`, also after a failure.
 * - device-e2b declares no `privateHosts`, so the suite's private host case checks that a private
 *   address is refused with the provider's documented text and reported in neither `asks` nor
 *   `privateAccess`.
 */

const filled = (v: string | undefined): v is string =>
  v !== undefined && v.trim() !== "" && !v.startsWith("替换为");
const env = process.env;
const API_KEY = env.CAPYBARA_TEST_E2B_API_KEY;
const TEMPLATE = env.CAPYBARA_TEST_E2B_TEMPLATE;
const READY = filled(API_KEY);

if (!READY) console.info("[e2b-live] skipped: CAPYBARA_TEST_E2B_API_KEY not filled");

const sig = () => AbortSignal.timeout(180_000);
const DECLARATIONS = {
  owner: false,
  outsideSandbox: false,
  privateHosts: false,
  egressAllowlist: true,
  hostServices: false,
} as const;

describe.skipIf(!READY)("device-e2b on device-provider@2 (live)", { timeout: 600_000 }, () => {
  const db = historyDatabase();
  let api: E2BApi;
  let sbx: DeviceProvider;
  /** A new provider object each time: nothing in memory is shared between two of them. */
  let makeProvider: () => DeviceProvider;
  const names: string[] = [];

  // The live job forwards a public HTTP endpoint to this listener, preserving query strings
  // and streaming responses. This keeps the observer and the test on one clock.
  const active = new Map<string, Set<ServerResponse>>();
  const closed = new Map<string, number>();
  const server = createServer((req, res) => {
    const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("conformance");
    if (!id) return res.writeHead(400).end();
    const open = active.get(id) ?? new Set<ServerResponse>();
    active.set(id, open);
    open.add(res);
    let n = 0;
    const beat = setInterval(() => res.write(`beat ${n++} ${Date.now()}\n`), 50);
    res.on("close", () => {
      clearInterval(beat);
      open.delete(res);
      if (!closed.has(id)) closed.set(id, Date.now());
    });
  });
  const endpoint = env.CAPYBARA_TEST_E2B_HELD_URL;
  beforeAll(async () => {
    const port = Number(env.CAPYBARA_TEST_E2B_HELD_PORT);
    if (
      !filled(endpoint) ||
      new URL(endpoint).protocol !== "http:" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      throw new Error(
        "E2B live conformance requires CAPYBARA_TEST_E2B_HELD_URL and CAPYBARA_TEST_E2B_HELD_PORT",
      );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });

    const cfg = DeploymentConfig.parse({
      apiKey: API_KEY,
      ...(filled(TEMPLATE) && { template: TEMPLATE }),
      ...(filled(env.CAPYBARA_TEST_E2B_API_URL) && { apiUrl: env.CAPYBARA_TEST_E2B_API_URL }),
      ...(filled(env.CAPYBARA_TEST_E2B_DOMAIN) && { domain: env.CAPYBARA_TEST_E2B_DOMAIN }),
      timeoutSeconds: 900,
    });
    const log = { info: () => undefined, warn: console.warn, error: console.error };
    api = createE2BApi(cfg.apiUrl ?? `https://api.${cfg.domain}`, cfg.apiKey, fetch);
    makeProvider = () => createE2BSandbox(providerConfig(cfg), { db, fetch, log });
    sbx = makeProvider();
  });

  afterAll(async () => {
    for (const open of active.values()) for (const r of open) r.destroy();
    server.close();
    if (!sbx) return;
    for (const name of names) await sbx.destroyFileSystemByName(name, sig());
  });

  const newDevice = async (
    provider: DeviceProvider,
    rules: OperationRules,
  ): Promise<{ h: SandboxHandle; dispose(): Promise<void> }> => {
    const name = `cap-device-perm-${randomUUID()}`;
    names.push(name);
    const fileSystem = await provider.createFileSystem({ name, limits: limits(), signal: sig() });
    const h = await provider.create({
      fence: FENCE,
      name,
      limits: limits(),
      rules,
      fileSystem,
      signal: sig(),
    });
    return { h, dispose: () => provider.destroyFileSystemByName(name, sig()) };
  };

  runDeviceProviderConformance(
    {
      name: "device-e2b conformance",
      declarations: DECLARATIONS,
      provider: () => makeProvider(),
      // `destroy` only pauses an E2B sandbox (the files stay): the file system's own destruction is
      // what makes the instance gone
      makeGone: (h, provider) => provider.destroyFileSystem({ id: h.id }, sig()),
      handle: (provider, { rules }) => newDevice(provider, rules),
      // 10.x of the VM's own network: refused by E2B's denyOut, never asked, never reached
      privateTarget: { host: "10.0.0.1", port: 8080, token: "never-answered" },
      // Measurement slack of the "a narrowing call cuts open connections" case: E2B is reached over
      // the internet, so the FIN of a cut connection and the exec response travel different paths
      // and may arrive reordered, and a lost FIN is retransmitted after 200 ms or more. This is slack
      // for the harness's observation, never permission to cut after the call returned.
      cutAllowanceMs: 1000,
      e2b: {
        async assertPaused(h) {
          const info = await api.json<{ state: string }>(
            "GET",
            `/sandboxes/${encodeURIComponent(h.id)}`,
            { signal: sig() },
          );
          expect(info.data.state).toBe("paused");
        },
        reportResidual(name) {
          console.warn(name);
        },
      },
      heldConnection: {
        url: endpoint ?? "",
        openConnections: (id) => active.get(id)?.size ?? 0,
        closedAt: (id) => closed.get(id),
      },
      privateRefusal:
        /Private addresses on this device belong to its hosting provider's infrastructure and are not reachable\./,
    },
    [],
  );

  it("refuses a private address without an ask, with the documented text", async () => {
    const { h, dispose } = await newDevice(sbx, instanceRules());
    try {
      const r = await sbx.exec(
        h,
        {
          command: "curl -sS -m 5 http://10.0.0.1:8080/",
          timeoutMs: 30_000,
          maxOutputBytes: 64 * 1024,
          tag: newExecTag(),
          actor: { accountId: "live", conversationId: "live" },
          rules: instanceRules({ privateHosts: [] }),
        },
        sig(),
      );
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain(PRIVATE_ADDRESS_REFUSAL);
      expect(r.network ?? { asks: [], privateAccess: [] }).toEqual({ asks: [], privateAccess: [] });
    } finally {
      await dispose();
    }
  });
});
