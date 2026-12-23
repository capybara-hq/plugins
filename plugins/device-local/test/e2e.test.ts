import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deviceServiceFilesDigest,
  type ExtensionContext,
  extensionDefinitionOf,
  type OperationRules,
} from "@capybara-hq/plugin-sdk";
import {
  type ConversationEvent,
  createDb,
  createLocalAccount,
  createOrg,
  DEVICE_SERVICE_ECHO_SCRIPT,
  enableModelProviders,
  eventsOf,
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
  postMessage,
  runDeviceProviderConformance,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  TEST_PASSWORD,
  type TestContainer,
  type TestKernel,
  testKernelConfig,
  waitFor,
  waitForTerminal,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import plugin, { createDeviceLocalProvider, pgRows, reportFor, storeOver } from "../src/index.js";
import { LIMITS } from "./fakes.js";

/**
 * End to end with the PUBLISHED `capybara-device` (installed from npm at {@link DEVICE_VERSION}): a kernel with this
 * plugin and model-fake listens on a real port; the program signs in through the kernel's code
 * flow into a device of `device-local`, connects and runs a `Bash` call of a conversation. Then the
 * cases only a real program can show: a restart keeps the generation, another machine signing in replaces the first; deleting the
 * device ends the program. Every program runs under a temporary HOME (never the real
 * `~/.capybara/device`). Runs only with `CAPYBARA_TEST_DEVICE_LOCAL_E2E` set (Docker for
 * the test containers; the program's own sandbox of the host OS).
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const DEVICE_LOCAL = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";
// Until the protocol 10 release is pinned the isolated job must select its exact package.
const DEVICE_VERSION = process.env.CAPYBARA_TEST_DEVICE_LOCAL_E2E_VERSION;
let program: string;
let programDir: string;

/** What the published program prints when it ends for each reason (its `client.js`). */
const DELETED = "The device was deleted on the deployment";
const REPLACED = "This machine connected elsewhere";

type ToolResultEvent = Extract<ConversationEvent, { type: "tool_result" }>;

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let publicUrl: string;
const machines: Machine[] = [];

/** A free TCP port on loopback (the kernel's public URL must name it before it starts). */
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/** One computer: its own temporary HOME and config directory, and the program's runs. */
class Machine {
  output = "";
  proc: ChildProcess | undefined;
  exited: Promise<number | null> = Promise.resolve(null);

  private constructor(readonly home: string) {}

  static async create(): Promise<Machine> {
    // short: the program's control socket lives under it (a unix socket path is at most 103 bytes
    // on macOS, whose tmpdir alone is about 50)
    const base = process.platform === "darwin" ? "/tmp" : tmpdir();
    const m = new Machine(await realpath(await mkdtemp(join(base, "cdl-"))));
    machines.push(m);
    return m;
  }

  private env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.home,
      LANG: "en_US.UTF-8",
    };
  }

  /**
   * Runs `capybara-device <args>` in the background, collecting stdout and stderr; `stdin: "pipe"`
   * keeps standard input open for answers.
   */
  run(args: string[], stdin: "ignore" | "pipe" = "ignore"): ChildProcess {
    const proc = spawn(process.execPath, [program, ...args], {
      env: this.env(),
      cwd: this.home,
      stdio: [stdin, "pipe", "pipe"],
    });
    this.proc = proc;
    const take = (b: Buffer) => {
      this.output += b.toString("utf8");
    };
    proc.stdout?.on("data", take);
    proc.stderr?.on("data", take);
    this.exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
    return proc;
  }

  /**
   * `capybara-device login --url <kernel> --json`, confirmed over HTTP with the person's session:
   * into a new device or a replacement connection under this temporary HOME.
   */
  async login(session: string, orgId: string, into: { name: string } | { deviceId: string }) {
    const from = this.output.length;
    const proc = this.run(["login", "--url", publicUrl, "--json"], "pipe");
    const events = () =>
      this.output
        .slice(from)
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    // answer the host-services question as soon as it is asked (whenever in the flow it comes)
    const answer = () => {
      if (proc.stdin?.writable && events().some((e) => e.event === "question")) {
        proc.stdin.end(`${JSON.stringify({ answer: "yes" })}\n`);
        proc.stdout?.off("data", answer);
      }
    };
    proc.stdout?.on("data", answer);
    const verification = await waitFor(
      async () => events().find((e) => e.event === "verification"),
      60_000,
      "the login's code",
    ).catch((e: unknown) => {
      throw new Error(`${String(e)}; program output: ${this.output}`);
    });
    const confirmed = await k.http.inject({
      method: "POST",
      url: "/api/v1/device/confirm",
      headers: { "x-capybara-csrf": "1", "content-type": "application/json", cookie: session },
      payload: JSON.stringify({
        userCode: verification.userCode,
        orgId,
        provider: "device-local",
        ...into,
      }),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(await this.exited, this.output).toBe(0);
    expect(
      events().some((e) => e.event === "question" && e.id === "host-services"),
      this.output,
    ).toBe(true);
    const done = events().find((e) => e.event === "done");
    expect(done, this.output).toBeDefined();
    expect(proc.exitCode).toBe(0);
    return String(done?.deviceId);
  }

  /**
   * `capybara-device start` in the foreground (`-c <deviceId>` with `connection`: a computer with
   * several connections); resolves once the device reads online.
   */
  async start(orgId: string, deviceId: string, owner: KernelRequest, connection = false) {
    this.run(connection ? ["start", "-c", deviceId] : ["start"]);
    await waitFor(
      async () => ((await deviceView(owner, orgId, deviceId)).online ? true : undefined),
      60_000,
      "the device online",
    ).catch((e: unknown) => {
      throw new Error(`${String(e)}; program output: ${this.output}`);
    });
  }

  /** Waits for the running program to end; its exit code. */
  async ended(): Promise<number | null> {
    return await this.exited;
  }

  /** Stops the running program with SIGTERM (a deliberate stop) and waits for it. */
  async stop(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGTERM");
      await this.exited;
    }
  }

  async dispose(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGKILL");
      await this.exited;
    }
    await rm(this.home, { recursive: true, force: true });
  }
}

async function deviceView(owner: KernelRequest, orgId: string, deviceId: string) {
  const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/devices/${deviceId}` });
  expect(r.statusCode, r.body).toBe(200);
  return (
    r.json() as {
      device: {
        online: boolean | null;
        name: string | null;
      };
    }
  ).device;
}

/** Signs `name` in and returns the session's Cookie header value (the device confirm needs it). */
async function sessionCookie(name: string): Promise<string> {
  const res = await k.http.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
    payload: JSON.stringify({ login: name, password: TEST_PASSWORD }),
  });
  expect(res.statusCode, res.body).toBe(200);
  const set = res.headers["set-cookie"];
  return (Array.isArray(set) ? set : [String(set)]).map((c) => c.split(";")[0]).join("; ");
}

/** The plugin's binding row of `deviceId` (schema `plugin_device_local`). */
async function bindingRow(deviceId: string) {
  const r = await sql<{ generation: string; unattested: boolean; status: string }>`
    SELECT generation, unattested, status FROM plugin_device_local.bindings
    WHERE device_id = ${deviceId}`.execute(raw);
  return r.rows[0];
}

async function machineEpoch(deviceId: string): Promise<number | undefined> {
  const r = await sql<{ machine_epoch: number }>`
    SELECT machine_epoch FROM plugin_device_local.connections WHERE device_id = ${deviceId}`.execute(
    raw,
  );
  return r.rows[0]?.machine_epoch;
}

describe.skipIf(!process.env.CAPYBARA_TEST_DEVICE_LOCAL_E2E)(
  "device-local with the published capybara-device",
  { timeout: 180_000 },
  () => {
    let owner: KernelRequest;
    let session: string;
    let orgId: string;
    let agentId: string;
    let deviceId: string;
    let calls = 0;
    let conv: string;

    let relay: Pick<ExtensionContext, "dialIn" | "log">;
    beforeAll(async () => {
      if (!DEVICE_VERSION || !/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(DEVICE_VERSION))
        throw new Error(
          "Set CAPYBARA_TEST_DEVICE_LOCAL_E2E_VERSION to a published protocol 10 version",
        );
      // Capture only the real provider's transport. The suite recreates its provider
      // on each case and restart and reads the same persisted PG rows as the kernel.
      // The kernel normalizes the authored definition again before calling setup.
      const definition = extensionDefinitionOf(plugin);
      const setup = definition.setup;
      vi.spyOn(definition, "setup").mockImplementation((ctx) => {
        relay = { dialIn: ctx.dialIn, log: ctx.log };
        return setup(ctx);
      });

      programDir = await realpath(await mkdtemp(join(tmpdir(), "cdl-program-")));
      const npm = spawn(
        "npm",
        [
          "install",
          "--prefix",
          programDir,
          "--no-audit",
          "--no-fund",
          "--ignore-scripts",
          `@capybara-hq/device@${DEVICE_VERSION}`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let npmOut = "";
      npm.stdout.on("data", (b: Buffer) => {
        npmOut += b.toString("utf8");
      });
      npm.stderr.on("data", (b: Buffer) => {
        npmOut += b.toString("utf8");
      });
      const installed = await new Promise<number | null>((resolve) => npm.on("exit", resolve));
      expect(installed, npmOut).toBe(0);
      program = join(programDir, "node_modules/@capybara-hq/device/bin/capybara-device.mjs");
      [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
      raw = createDb(pgc.url, 3);
      db = kernelDb(raw);
      const port = await freePort();
      publicUrl = `http://127.0.0.1:${port}`;
      k = await startTestKernel(
        testKernelConfig(
          { pg: pgc.url, redis: rd.url },
          {
            extensions: [MODEL_FAKE, DEVICE_LOCAL],
            roles: ["api", "worker", "gateway"],
            http: { port, publicUrl: `${publicUrl}/` },
          },
        ),
        { resolveFrom: PLUGIN_DIR },
      );
      expect(relay !== undefined).toBe(true);
      await createLocalAccount(db, "owner");
      owner = await login(k, "owner");
      session = await sessionCookie("owner");
      orgId = await createOrg(owner);
      await enableModelProviders(owner, orgId, ["model-fake"]);
      const on = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/device-local`,
        payload: { enabled: true },
      });
      expect(on.statusCode, on.body).toBe(200);
      const agent = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/agents`,
        payload: {
          definition: {
            name: "Coder",
            instructions: "Use the device.",
            model: { provider: "model-fake", model: "fake-1" },
            disabledTools: [],
          },
          visibility: "org",
        },
      });
      expect(agent.statusCode, agent.body).toBe(201);
      agentId = (agent.json() as { agent: { id: string } }).agent.id;
    }, 300_000);

    afterAll(async () => {
      for (const m of machines.splice(0)) await m.dispose();
      await k?.close();
      vi.restoreAllMocks();
      await raw?.destroy();
      await Promise.all([pgc?.stop(), rd?.stop()]);
      if (programDir) await rm(programDir, { recursive: true, force: true });
    }, 120_000);

    /** A conversation bound to the device. */
    async function conversationOn(device: string): Promise<string> {
      const r = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations`,
        payload: { agentId, deviceId: device },
      });
      expect(r.statusCode, r.body).toBe(201);
      calls = 0;
      return (r.json() as { conversation: { id: string } }).conversation.id;
    }

    /** One `Bash` call through the conversation (model-fake's `tool:` script); its result. */
    async function bash(command: string) {
      await postMessage(
        owner,
        orgId,
        conv,
        `tool:Bash:${JSON.stringify({
          description: "E2E step",
          command,
        })}`,
      );
      calls += 1;
      await waitForTerminal(db, conv, calls, 120_000);
      const results = (await eventsOf(db, conv)).filter(
        (e): e is ToolResultEvent => e.type === "tool_result",
      );
      const r = results.at(-1) as ToolResultEvent;
      expect(r.payload.toolKey).toBe("Bash");
      return r.payload;
    }

    describe("strict conformance on isolated local interfaces", () => {
      // The isolated job assigns both addresses locally. Binding a real server must
      // succeed before any probe runs. The suite checks the metadata token independently.
      const responder = (host: string) => {
        const target = { host, port: 0, token: randomUUID() };
        const server = httpServer((_req, res) => res.end(target.token));
        beforeAll(async () => {
          server.listen(0, host);
          await once(server, "listening");
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP responder");
          target.port = address.port;
        });
        afterAll(async () => {
          if (server.listening)
            await new Promise<void>((resolve, reject) =>
              server.close((e) => (e ? reject(e) : resolve())),
            );
        });
        return target;
      };
      runDeviceProviderConformance(
        {
          declarations: {
            owner: true,
            outsideSandbox: true,
            privateHosts: true,
            hostServices: true,
            egressAllowlist: false,
          },
          privateTarget: responder("10.77.0.2"),
          metadataTarget: responder("169.254.169.254"),
          provider() {
            const store = storeOver(pgRows(() => raw.withSchema("plugin_device_local"), orgId));
            return {
              ...createDeviceLocalProvider(relay, store),
              report: (device) => reportFor(store, device),
            };
          },
          async handle(provider, { rules }) {
            const machine = await Machine.create();
            const deviceId = await machine.login(session, orgId, { name: `local-${randomUUID()}` });
            const dispose = async () => {
              try {
                const res = await owner({
                  method: "DELETE",
                  url: `/api/v1/orgs/${orgId}/devices/${deviceId}`,
                });
                expect(res.statusCode, res.body).toBeLessThan(300);
              } finally {
                await machine.dispose();
              }
            };
            try {
              await machine.start(orgId, deviceId, owner);
              const signal = AbortSignal.timeout(30000);
              const name = `cap-device-${deviceId}`;
              const fileSystem = await provider.createFileSystem({ name, limits: LIMITS, signal });
              const h = await provider.create({
                fileSystem,
                name,
                limits: LIMITS,
                rules,
                signal,
                fence: { token: 1 },
              });
              return { h, dispose };
            } catch (e) {
              await dispose();
              throw e;
            }
          },
        },
        [],
      );
    });

    it("starts a cold 64 MiB service on the published device and reuses its verified digest", async () => {
      const machine = await Machine.create();
      const id = await machine.login(session, orgId, { name: `service-${randomUUID()}` });
      try {
        await machine.start(orgId, id, owner);
        const store = storeOver(pgRows(() => raw.withSchema("plugin_device_local"), orgId));
        const provider = createDeviceLocalProvider(relay, store);
        if (!provider.ensureService || !provider.stopService || !provider.serviceRequest)
          throw new Error("Missing device service operations");
        const signal = AbortSignal.timeout(90_000);
        const name = `cap-device-${id}`;
        const rules: OperationRules = {
          writeRoots: [],
          privateHosts: [],
          publicNetwork: "open",
        };
        const fileSystem = await provider.createFileSystem({ name, limits: LIMITS, signal });
        const handle = await provider.create({
          name,
          fileSystem,
          limits: LIMITS,
          rules,
          fence: { token: 1 },
          signal,
        });
        const script = new TextEncoder().encode(DEVICE_SERVICE_ECHO_SCRIPT);
        const spec = {
          name: "conformance.echo",
          runtime: "node" as const,
          entry: "echo.mjs",
          args: [],
          files: {
            "echo.mjs": script,
            "data.bin": new Uint8Array(64 * 1024 * 1024 - script.length).fill(37),
          },
        };
        const digest = deviceServiceFilesDigest(spec.files);
        const cold = await provider.ensureService(handle, spec, { rules }, signal);
        try {
          expect(cold).toMatchObject({ state: "running", filesDigest: digest });
          const warm = await provider.ensureService(handle, spec, { rules }, signal);
          expect(warm).toMatchObject({
            state: "running",
            filesDigest: digest,
            startedAt: cold.startedAt,
          });
          const response = await provider.serviceRequest(
            handle,
            spec.name,
            new TextEncoder().encode("ready"),
            {
              timeoutMs: 5_000,
              signal,
            },
          );
          expect(new TextDecoder().decode(response)).toBe("ready");
        } finally {
          await provider.stopService(handle, spec.name, AbortSignal.timeout(10_000));
        }
      } finally {
        try {
          const deleted = await owner({
            method: "DELETE",
            url: `/api/v1/orgs/${orgId}/devices/${id}`,
          });
          expect(deleted.statusCode, deleted.body).toBeLessThan(300);
        } finally {
          await machine.dispose();
        }
      }
    });

    let first: Machine;

    it("signs in through the kernel's code flow, connects and runs a command", async () => {
      first = await Machine.create();
      deviceId = await first.login(session, orgId, { name: `laptop-${randomUUID().slice(0, 6)}` });
      await first.start(orgId, deviceId, owner);
      conv = await conversationOn(deviceId);
      const r = await bash("echo hi");
      expect(r.isError, `${r.content}\n${first.output}`).toBe(false);
      expect(r.content).toMatch(/(^|\n)hi\n?/);
      expect(await bindingRow(deviceId)).toMatchObject({ status: "installed", unattested: false });
    });

    it("a restart keeps the generation on the same enrollment", async () => {
      const bound = await bindingRow(deviceId);
      // the same program again: it recovers its binding, the instance is kept
      await first.stop();
      await first.start(orgId, deviceId, owner);
      const again = await bash("echo again");
      expect(again.isError, `${again.content}\n${first.output}`).toBe(false);
      expect(again.content).toContain("again");
      expect((await bindingRow(deviceId))?.generation).toBe(bound?.generation);
    });

    let second: Machine;

    it("another machine signing in replaces the first", async () => {
      const epoch = await machineEpoch(deviceId);
      second = await Machine.create();
      await second.login(session, orgId, { deviceId });
      expect(await first.ended(), first.output).toBe(0);
      expect(first.output).toContain(REPLACED);
      await second.start(orgId, deviceId, owner);
      const r = await bash("echo second");
      expect(r.isError, `${r.content}\n${second.output}`).toBe(false);
      expect(r.content).toContain("second");
      expect(await machineEpoch(deviceId)).toBeGreaterThan(Number(epoch));
    });

    it("deleting the device ends the program with the deleted message", async () => {
      const deleted = await owner({
        method: "DELETE",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}`,
      });
      expect(deleted.statusCode, deleted.body).toBeLessThan(300);
      expect(await second.ended(), second.output).toBe(0);
      expect(second.output).toContain(DELETED);
      await waitFor(
        async () => ((await bindingRow(deviceId)) === undefined ? true : undefined),
        30_000,
        "the device binding removed by the deletion worker",
      );
    });
  },
);
