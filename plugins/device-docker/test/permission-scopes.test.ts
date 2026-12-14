import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  deviceExecTag,
  type ExecRequest,
  isSandboxGoneError,
  type OperationRules,
  type SandboxHandle,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { runDeviceProviderConformance } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDockerSandbox, type DockerSandboxProvider } from "../src/index.js";
import * as operations from "../src/operations.js";
import { newExecTag } from "./call-shapes.js";
import {
  buildTestImages,
  cleanupTestResources,
  docker,
  dockerAvailable,
  type SocketProxy,
  startSocketProxy,
  TEST_LABEL,
  type TestImages,
} from "./docker-env.js";

/**
 * `device-provider@2` on the actual provider: the real sandbox image, driven through the socket
 * proxy into a container with the provider's hardening, behind its own egress proxy. The shared
 * conformance suite of @capybara-hq/testing runs against it, with a private echo container on the
 * Docker bridge as the private host; the cases below are what only this provider can show: the
 * hardening, tagged background commands (status, tail, kill), private hosts per command, the
 * records of the commands that ran across a suspend, and rules that narrow at once. Skipped
 * without Docker.
 */

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };
const RUN = randomUUID().slice(0, 8);
/**
 * The private echo server's address, fixed so the conformance suite can name it when its cases are
 * registered: a /24 of its own on the test network (10/8 is a private range), picked among the
 * ranges no Docker network of this machine uses.
 */
function pickSubnet(): string {
  if (!dockerAvailable) return "10.250.250";
  const used = spawnSync("docker", ["network", "ls", "-q"], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean);
  const taken =
    used.length === 0
      ? ""
      : (spawnSync(
          "docker",
          ["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", ...used],
          { encoding: "utf8" },
        ).stdout ?? "");
  const start = Number.parseInt(RUN.slice(0, 2), 16);
  for (let i = 0; i < 200; i++) {
    const third = 100 + ((start + i) % 150);
    const prefix = `10.${third}.${Number.parseInt(RUN.slice(2, 4), 16)}`;
    if (!taken.includes(`10.${third}.`)) return prefix;
  }
  throw new Error("no free test subnet");
}
const SUBNET = pickSubnet();
const DECLARATIONS = {
  owner: false,
  outsideSandbox: false,
  privateHosts: true,
  egressAllowlist: true,
  hostServices: false,
} as const;
/** The public-looking name the held-connection server is reached by (pinned in the proxy). */
const HELD_NAME = "held.example.com";

/**
 * A server that holds connections open, for the conformance case that a narrowing call cuts them:
 * every GET is answered with a body that never ends, a line `beat <seq> <serverMs>` every 50 ms;
 * `open` counts the live ones per `conformance` id and `closed` when the first of them closed.
 */
const held = {
  port: 0,
  open: new Map<string, Set<ServerResponse>>(),
  closed: new Map<string, number>(),
  server: createServer((req, res) => {
    const id = new URL(req.url ?? "/", "http://x").searchParams.get("conformance") ?? "";
    const set = held.open.get(id) ?? new Set<ServerResponse>();
    held.open.set(id, set);
    set.add(res);
    res.writeHead(200, { "content-type": "text/plain" });
    let seq = 0;
    const beat = setInterval(() => res.write(`beat ${seq++} ${Date.now()}\n`), 50);
    const gone = () => {
      clearInterval(beat);
      if (set.delete(res) && !held.closed.has(id)) held.closed.set(id, Date.now());
    };
    res.on("close", gone);
    req.socket.on("close", gone);
  }),
};

/** This machine's address as the containers of `network` reach it (the host gateway). */
async function machineAddress(image: string, network: string): Promise<string> {
  const viaName = (
    await docker(
      "run",
      "--rm",
      "--network",
      network,
      "--label",
      `${TEST_LABEL}=${RUN}`,
      image,
      "node",
      "-e",
      "require('dns').lookup('host.docker.internal',{family:4},(e,a)=>console.log(e?'':a))",
    )
  ).trim();
  if (viaName !== "") return viaName;
  return (
    await docker("network", "inspect", network, "--format", "{{(index .IPAM.Config 0).Gateway}}")
  ).trim();
}

const METADATA_IP = "169.254.169.254";
const METADATA_TOKEN = randomUUID();
const ECHO_IP = `${SUBNET}.10`;
const sig = () => AbortSignal.timeout(300_000);
const LIMITS: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 512, maxCommandSeconds: 600 };

/** The whole instance writable, the public network an allowlist (empty: nothing public). */
const rules = (over: Partial<OperationRules> = {}): OperationRules => ({
  writeRoots: "instance",
  privateHosts: [],
  publicNetwork: { allowlist: [] },
  ...over,
});

if (!dockerAvailable && process.env.CI)
  throw new Error("Docker conformance requires a local Docker daemon.");
describe.skipIf(!dockerAvailable)(
  "device-docker on device-provider@2",
  { timeout: 1_800_000 },
  () => {
    let images: TestImages;
    let proxy: SocketProxy;
    let sbx: DockerSandboxProvider;
    let makeProvider: (
      hooks?: Parameters<typeof createDockerSandbox>[1],
      deniedCidrs?: string[],
    ) => DockerSandboxProvider;
    const echoIp = ECHO_IP;
    const netName = `capybara-sandbox-perm-${RUN}`;
    const metadataNet = `${netName}-metadata`;
    let metadataProxy: string;
    const made: string[] = [];

    /** One device (file system plus instance) under a fresh name. */
    const newDevice = async (
      provider: DockerSandboxProvider,
      baseline: OperationRules = rules(),
    ): Promise<{ h: SandboxHandle; name: string }> => {
      const name = `cap-device-perm-${randomUUID().slice(0, 8)}`;
      made.push(name);
      const fileSystem = await provider.createFileSystem({ name, limits: LIMITS, signal: sig() });
      const h = await provider.create({
        fence: FENCE,
        name,
        limits: LIMITS,
        rules: baseline,
        fileSystem,
        signal: sig(),
      });
      return { h: { ...h, networkFence: FENCE }, name };
    };

    const dispose = async (name: string) => {
      await sbx.destroyByName(name, sig(), FENCE).catch(() => undefined);
      await sbx.destroyFileSystemByName(name, sig()).catch(() => undefined);
    };

    const request = (
      command: string,
      over: Partial<OperationRules> = {},
      tag: string = newExecTag(),
    ): ExecRequest => ({
      command,
      timeoutMs: 120_000,
      maxOutputBytes: 1 << 20,
      tag,
      actor: { accountId: "acc-perm", conversationId: "conv-perm" },
      rules: rules(over),
    });

    function barrier() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { resolve, promise };
    }

    const poll = async <T>(what: string, check: () => Promise<T | undefined>): Promise<T> => {
      for (let i = 0; i < 400; i++) {
        const v = await check();
        if (v !== undefined) return v;
        await new Promise((r) => setImmediate(r));
      }
      throw new Error(`timed out waiting for ${what}`);
    };

    beforeAll(async () => {
      [images, proxy] = await Promise.all([
        buildTestImages(),
        startSocketProxy(),
        docker(
          "network",
          "create",
          "--label",
          `${TEST_LABEL}=${RUN}`,
          "--subnet",
          `${SUBNET}.0/24`,
          netName,
        ),
      ]);
      // A separate bridge only the test proxy joins. No address is added to a host interface.
      await docker(
        "network",
        "create",
        "--internal",
        "--label",
        `${TEST_LABEL}=${RUN}`,
        "--subnet",
        "169.254.169.248/29",
        metadataNet,
      );
      await docker(
        "run",
        "-d",
        "--label",
        `${TEST_LABEL}=${RUN}`,
        "--network",
        metadataNet,
        "--ip",
        METADATA_IP,
        images.egressImage,
        "node",
        "-e",
        `require('http').createServer((q,s)=>s.end('${METADATA_TOKEN}')).listen(8080)`,
      );
      // A private-range HTTP server on the Docker bridge: what a private host behind the provider is.
      await docker(
        "run",
        "-d",
        "--label",
        `${TEST_LABEL}=${RUN}`,
        "--network",
        netName,
        "--ip",
        ECHO_IP,
        "--user",
        "root",
        images.egressImage,
        "node",
        "-e",
        "require('http').createServer((q,s)=>s.end('echo-ok')).listen(8080)",
      );
      // the held-connection server runs here, on the harness's clock; the egress proxy reaches it
      // on a public-looking name pinned to the address the Docker network has for this machine
      await new Promise<void>((r) => held.server.listen(0, "0.0.0.0", r));
      held.port = (held.server.address() as AddressInfo).port;
      const hostIp = await machineAddress(images.egressImage, netName);
      // a new provider object each time: nothing in memory is shared between two of them
      makeProvider = (hooks = {}, deniedCidrs) =>
        createDockerSandbox(
          {
            endpoint: proxy.endpoint,
            deniedCidrs,
            runtime: "runc",
            network: netName,
            egressProxyImage: images.egressImage,
            defaultImage: images.sandboxImage,
          },
          { ...hooks, labels: { [TEST_LABEL]: RUN }, egressTestHosts: { [HELD_NAME]: hostIp } },
        );
      sbx = makeProvider();
    }, 1_800_000);

    afterAll(async () => {
      for (const set of held.open.values()) for (const r of set) r.destroy();
      held.server.close();
      await cleanupTestResources(RUN);
      await proxy?.stop();
    }, 300_000);

    runDeviceProviderConformance(
      {
        name: "device-docker conformance",
        declarations: DECLARATIONS,
        provider: () => makeProvider(),
        handle: async (provider, { rules: baseline }) => {
          const { h, name } = await newDevice(provider as DockerSandboxProvider, baseline);
          metadataProxy = `${name}-egress`;
          return { h, dispose: () => dispose(name) };
        },
        privateTarget: { host: ECHO_IP, port: 8080, token: "echo-ok" },
        metadataTarget: {
          host: METADATA_IP,
          port: 8080,
          token: METADATA_TOKEN,
          async control() {
            await docker("network", "connect", metadataNet, metadataProxy);
            const response = await docker(
              "exec",
              metadataProxy,
              "node",
              "-e",
              `fetch("http://${METADATA_IP}:8080/").then(async r=>console.log(JSON.stringify({status:r.status,body:await r.text()})))`,
            );
            return JSON.parse(response);
          },
        },
        heldConnection: {
          get url() {
            return `http://${HELD_NAME}:${held.port}/hold`;
          },
          openConnections: (id) => held.open.get(id)?.size ?? 0,
          closedAt: (id) => held.closed.get(id),
        },
      },
      [],
    );

    it("rejects UUIDv4, malformed and future tags before both start paths", async () => {
      const fake = { id: "cap-nonexistent" };
      for (const tag of [
        randomUUID(),
        "broken",
        deviceExecTag(Date.now() + 600000, randomUUID()),
      ]) {
        await expect(sbx.exec(fake, request("true", {}, tag), sig())).rejects.toThrow(/tag/);
        await expect(sbx.startBackground(fake, request("true", {}, tag), sig())).rejects.toThrow(
          /tag/,
        );
      }
    });

    it("keeps the container hardening unchanged and ships no operation runtime", async () => {
      const { h, name } = await newDevice(sbx);
      try {
        const inspect = JSON.parse(await docker("inspect", h.id))[0].HostConfig;
        expect(inspect.CapDrop).toEqual(["ALL"]);
        expect(inspect.CapAdd ?? []).toEqual([]);
        expect(inspect.SecurityOpt).toEqual(["no-new-privileges:true"]);
        expect(inspect.ReadonlyRootfs).toBe(true);
        expect(inspect.Privileged).toBe(false);
        expect(inspect.PidsLimit).toBe(1024);
        // the instance's only network is its internal one, whose peer is the egress proxy
        expect(inspect.NetworkMode).toBe(`${name}-net`);
        const r = await sbx.exec(h, request("ls /opt/capybara-runtime 2>&1; id -u"), sig());
        expect(r.stdout).toMatch(/No such file[\s\S]*1000/);
      } finally {
        await dispose(name);
      }
    });

    it("declares what it enforces", () => {
      expect(sbx.declarations).toEqual(DECLARATIONS);
    });

    describe("tagged commands", () => {
      let h: SandboxHandle;
      let name: string;
      beforeAll(async () => {
        ({ h, name } = await newDevice(sbx));
      });
      afterAll(async () => {
        await dispose(name);
      });

      it("distinguishes a tagged foreground kill from an ordinary exit 137", async () => {
        const req = request("printf out; printf err >&2; touch /workspace/fg-ready; exec sleep 60");
        let reports = 0;
        const flaky = makeProvider({
          beforeReport: async () => {
            if (++reports === 1) throw new Error("report lost after kill");
          },
        });
        const running = flaky.exec(h, req, sig());
        await poll("foreground readiness", async () =>
          (await sbx.stat(h, { path: "/workspace/fg-ready", rules: rules() }, sig()))
            ? true
            : undefined,
        );
        expect((await sbx.kill(h, { tags: [req.tag] }, sig())).stopped).toEqual([req.tag]);
        expect(await running).toMatchObject({
          exitCode: null,
          timedOut: false,
          stdout: "out",
          stderr: "err",
        });
        expect(reports).toBe(2);
        await expect(sbx.exec(h, req, sig())).rejects.toThrow(/stopped/);
        expect(
          await sbx.exec(h, { ...req, tag: newExecTag(), command: "exit 137" }, sig()),
        ).toMatchObject({ exitCode: 137, timedOut: false });
      });

      it("keeps the result inconclusive when both wrapper exit reports are lost", async () => {
        const offline = makeProvider({
          beforeReport: async () => {
            throw new Error("offline");
          },
        });
        expect(await offline.exec(h, request("printf out; exit 137"), sig())).toMatchObject({
          exitCode: null,
          timedOut: false,
          stdout: "out",
        });
      });

      it("reuses admission on a Docker 409 before either launch", async () => {
        const provider = makeProvider({
          beforeLaunch: async () => {
            await docker("pause", h.id);
          },
        });
        const fg = request("printf F >> /workspace/retried");
        expect((await provider.exec(h, fg, sig())).exitCode).toBe(0);
        const bg = request("printf B >> /workspace/retried");
        await provider.startBackground(h, bg, sig());
        await poll("retried command exit", async () =>
          (await sbx.backgroundStatus(h, { tag: bg.tag }, sig())).state === "exited"
            ? true
            : undefined,
        );
        expect((await sbx.exec(h, request("cat /workspace/retried"), sig())).stdout).toBe("FB");
      });

      it("waits for a shared status lock and launches exactly once", async () => {
        const req = request("printf x >>/workspace/starts");
        const registration = `/var/lib/capybara/history/tags/${req.tag}`;
        const shell = (script: string) =>
          docker("exec", "-u", "1000", h.id, "sh", "-c", script, "sh", registration);
        const first = makeProvider({
          beforeLaunch: async () => {
            await docker(
              "exec",
              "-d",
              "-u",
              "1000",
              h.id,
              "/usr/bin/python3",
              "-I",
              "-c",
              `
import os, sys, fcntl, time
with open(sys.argv[1]) as f:
    fcntl.flock(f, fcntl.LOCK_SH)
    open("/tmp/reader-ready","x").close()
    deadline = time.monotonic()+30
    while not os.path.exists("/tmp/reader-release") and time.monotonic() < deadline:
        time.sleep(0.01)
`,
              registration,
            );
            await poll(
              "reader",
              async () =>
                (await shell("test ! -f /tmp/reader-ready || echo ready")).trim() || undefined,
            );
          },
        });
        const launch = first.startBackground(h, req, sig());
        try {
          const waiter = poll(
            "exclusive waiter",
            async () =>
              (
                await shell(
                  'grep -E -- "-> FLOCK .*WRITE .*:$(stat -c %i "$1") " /proc/locks || true',
                )
              ).trim() || undefined,
          );
          await Promise.race([
            waiter,
            launch.then(() => {
              throw new Error("Launch did not wait for the reader");
            }),
          ]);
        } finally {
          await shell("touch /tmp/reader-release");
        }
        await launch;
        await poll("command exit", async () =>
          (await sbx.backgroundStatus(h, { tag: req.tag }, sig())).state === "exited"
            ? true
            : undefined,
        );
        await sbx.startBackground(h, req, sig());
        expect(await shell("cat /workspace/starts")).toBe("x");
      });

      it("keeps a delayed launch unresolved and refuses a duplicate until the supervisor confirms", async () => {
        const admitted = barrier();
        const launch = barrier();
        const delayed = makeProvider({
          beforeLaunch: async () => {
            admitted.resolve();
            await launch.promise;
          },
        });
        const req = request("touch /workspace/too-late");
        const pending = delayed.startBackground(h, req, sig());
        try {
          await Promise.race([admitted.promise, pending]);
          expect((await sbx.backgroundStatus(h, { tag: req.tag }, sig())).state).toBe("running");
          await expect(sbx.startBackground(h, req, sig())).rejects.toThrow(/not been confirmed/);
          expect((await sbx.kill(h, { tags: [req.tag] }, sig())).stopped).toEqual([req.tag]);
        } finally {
          launch.resolve();
        }
        await expect(pending).rejects.toThrow();
        expect(
          await sbx.stat(h, { path: "/workspace/too-late", rules: rules() }, sig()),
        ).toBeNull();
      });

      it("leaves a frozen supervisor owed, then reaps its detached child after the shell has gone", async () => {
        const req = request(
          "setsid sleep 483 </dev/null >/dev/null 2>&1 & echo $! >/tmp/detached; sleep 421",
        );
        await sbx.startBackground(h, req, sig());
        const pid = await poll(
          "detached child",
          async () =>
            (
              await docker("exec", h.id, "sh", "-c", "cat /tmp/detached 2>/dev/null || true")
            ).trim() || undefined,
        );
        const supervisor = (
          await docker("exec", "-u", "1000", h.id, "cat", `/var/lib/capybara/bg/run/${req.tag}.pid`)
        ).trim();
        await docker(
          "exec",
          "-u",
          "1000",
          h.id,
          "sh",
          "-c",
          'kill -STOP "$1"; kill -KILL "$(ps -o ppid= -p "$2" | tr -d " ")"',
          "sh",
          supervisor,
          pid,
        );
        try {
          expect(await sbx.kill(h, { tags: [req.tag] }, sig())).toEqual({
            killed: [],
            stopped: [],
          });
          expect((await sbx.backgroundStatus(h, { tag: req.tag }, sig())).state).toBe("running");
        } finally {
          await docker("exec", "-u", "1000", h.id, "sh", "-c", 'kill -CONT "$1"', "sh", supervisor);
        }
        expect((await makeProvider().kill(h, { tags: [req.tag] }, sig())).stopped).toEqual([
          req.tag,
        ]);
        await docker("exec", h.id, "test", "!", "-e", `/proc/${pid}`);
      });

      it("does not restart a live sibling when verification fails", async () => {
        const req = request("sleep 60");
        await sbx.startBackground(h, req, sig());
        const broken = makeProvider({
          beforeVerify: async () => {
            throw new Error("Docker exec failed");
          },
        });
        const tag = newExecTag();
        expect(await broken.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [] });
        expect((await sbx.backgroundStatus(h, { tag: req.tag }, sig())).state).toBe("running");
        expect((await sbx.kill(h, { tags: [tag, req.tag] }, sig())).stopped).toEqual([
          tag,
          req.tag,
        ]);
      });

      it("keeps a managed artifact and tail across pruning and resume, refusing expired retention", async () => {
        const req = request('python3 -c \'print("x" * 100000 + "END", end="")\'');
        req.maxOutputBytes = 65_536;
        const outputPath = "/workspace/tasks/managed.log";
        const background = { outputPath, taskId: "bt_abcdef", retainUntilMs: Date.now() - 1 };
        await expect(sbx.startBackground(h, { ...req, background }, sig())).rejects.toThrow(
          /expired/,
        );
        const tag = req.tag;
        expect((await sbx.backgroundStatus(h, { tag }, sig())).state).toBe("unknown");
        background.retainUntilMs = Date.now() + 300000;
        await sbx.startBackground(h, { ...req, background }, sig());
        await poll("managed exit", async () =>
          (await sbx.backgroundStatus(h, { tag }, sig())).state === "exited" ? true : undefined,
        );
        await docker(
          "exec",
          "-u",
          "1000",
          h.id,
          "sh",
          "-c",
          'cd /var/lib/capybara/bg/spool && for i in $(seq 66); do touch "fake$i.spool"; done',
        );
        await sbx.startBackground(h, request("true"), sig());
        await sbx.suspend(h, sig());
        await sbx.resume(h, { rules: rules() }, sig());
        expect(
          await sbx.backgroundTail(h, { tag, fromByte: 0, maxBytes: 65_536 }, sig()),
        ).toMatchObject({ stdout: "x".repeat(65_536), truncated: true });
        const file = await sbx.readFile(
          h,
          { path: outputPath, maxBytes: 110_000, rules: rules() },
          sig(),
        );
        expect(new TextDecoder().decode(file?.data)).toBe(`${"x".repeat(100_000)}END`);
      });

      it("runs a background command: status, tail windows split by stream, kill, a repeated start", async () => {
        const tag = newExecTag();
        const req = request(
          "echo out-1; echo err-1 >&2; echo out-2; sleep 60",
          { privateHosts: [] },
          tag,
        );
        const started = await sbx.startBackground(h, req, sig());
        expect(new Date(started.startedAt).toISOString()).toBe(started.startedAt);
        // a repeated start answers the first one's time and starts nothing
        expect(await sbx.startBackground(h, req, sig())).toEqual(started);
        expect((await sbx.backgroundStatus(h, { tag }, sig())).state).toBe("running");

        const all = await poll("the output", async () => {
          const t = await sbx.backgroundTail(h, { tag, fromByte: 0, maxBytes: 65_536 }, sig());
          return t.stdout.includes("out-2") && t.stderr.includes("err-1") ? t : undefined;
        });
        expect(all.stdout).toBe("out-1\nout-2\n");
        expect(all.stderr).toBe("err-1\n");
        expect(all.truncated).toBe(false);
        // windows continue where the last stopped, in the combined byte count
        const first = await sbx.backgroundTail(h, { tag, fromByte: 0, maxBytes: 4 }, sig());
        const rest = await sbx.backgroundTail(
          h,
          { tag, fromByte: first.nextByte, maxBytes: 65_536 },
          sig(),
        );
        expect(first.stdout + rest.stdout).toBe(all.stdout);
        expect(first.stderr + rest.stderr).toBe(all.stderr);
        // at the end: empty, and the next byte stays
        const end = await sbx.backgroundTail(
          h,
          { tag, fromByte: all.nextByte, maxBytes: 100 },
          sig(),
        );
        expect(end).toEqual({ stdout: "", stderr: "", nextByte: all.nextByte, truncated: false });

        // kill answers the tags it stopped; a tag that is not running is left out, not an error
        const other = newExecTag();
        const killed = await sbx.kill(h, { tags: [tag, other] }, sig());
        expect(killed).toEqual({ killed: [tag], stopped: [tag, other] });
        const restarted = makeProvider();
        expect(await restarted.kill(h, { tags: [tag, other] }, sig())).toEqual({
          killed: [],
          stopped: [tag, other],
        });
        await expect(restarted.exec(h, request("true", {}, other), sig())).rejects.toThrow(
          /stopped/,
        );
        await expect(
          restarted.startBackground(h, request("true", {}, other), sig()),
        ).rejects.toThrow(/stopped/);
        const status = await sbx.backgroundStatus(h, { tag }, sig());
        expect(status.state).toBe("exited");
        expect(status.exitCode ?? null).toBeNull();
        expect(await sbx.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [tag] });
      });

      it("answers a finished command's exit code, and unknown for a tag that never ran", async () => {
        const tag = newExecTag();
        await sbx.startBackground(h, request("echo hi; exit 3", {}, tag), sig());
        const status = await poll("the exit", async () => {
          const s = await sbx.backgroundStatus(h, { tag }, sig());
          return s.state === "exited" ? s : undefined;
        });
        expect(status.exitCode).toBe(3);
        expect((await sbx.backgroundStatus(h, { tag: newExecTag() }, sig())).state).toBe("unknown");
        // a foreground command's tag is known as well
        const fg = newExecTag();
        const r = await sbx.exec(h, request("true", {}, fg), sig());
        expect(r.exitCode).toBe(0);
        expect((await sbx.backgroundStatus(h, { tag: fg }, sig())).state).toBe("exited");
      });

      it("drains queued output when an artifact write spans the deadline", async () => {
        // Gate the first artifact write until the leader has queued both final
        // markers and exited. Advance the clock without reaping the leader.
        const script = operations.BACKGROUND_SCRIPT.replace(
          "    remaining = memoryview(data)",
          `    if data == b"head":
        open("/tmp/release-final", "x").close()
        os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT)
        time.monotonic = lambda: float("inf")
    remaining = memoryview(data)`,
        );
        const tag = newExecTag();
        const outputPath = "/workspace/tasks/drained.log";
        const launch = vi.spyOn(operations, "BACKGROUND_SCRIPT", "get").mockReturnValue(script);
        try {
          await sbx.startBackground(
            h,
            {
              ...request(
                "printf head; while [ ! -f /tmp/release-final ]; do :; done; sleep 60 & printf final; printf error >&2; exit 0",
                {},
                tag,
              ),
              background: { outputPath, taskId: "bt_drainx", retainUntilMs: Date.now() + 300000 },
            },
            sig(),
          );
        } finally {
          launch.mockRestore();
        }
        const check = async () => {
          const status = await poll("deadline exit", async () => {
            const s = await sbx.backgroundStatus(h, { tag }, sig());
            return s.state === "exited" ? s : undefined;
          });
          expect(status.exitCode).toBe(0);
          expect(status.timedOut).toBeUndefined();
        };
        const checkBytes = async () => {
          const tail = await sbx.backgroundTail(h, { tag, fromByte: 0, maxBytes: 1024 }, sig());
          expect(tail).toEqual({
            stdout: "headfinal",
            stderr: "error",
            truncated: false,
            nextByte: 14,
          });
          const file = await sbx.readFile(
            h,
            { path: outputPath, maxBytes: 1024, rules: rules() },
            sig(),
          );
          expect(new TextDecoder().decode(file?.data)).toMatch(/^head(finalerror|errorfinal)$/);
        };
        await check();
        await checkBytes();
        await sbx.suspend(h, sig());
        await check();
        await sbx.resume(h, { rules: rules() }, sig());
        await checkBytes();
      });

      it("records a timeout only when the supervisor ends the command, including across suspension", async () => {
        const timeout = newExecTag();
        const cancelled = newExecTag();
        const exits = new Map([
          [newExecTag(), 124],
          [newExecTag(), 137],
        ]);
        await sbx.startBackground(
          h,
          { ...request("exec sleep 60", {}, timeout), timeoutMs: 250 },
          sig(),
        );
        await sbx.startBackground(h, request("exec sleep 60", {}, cancelled), sig());
        expect((await sbx.kill(h, { tags: [cancelled] }, sig())).stopped).toEqual([cancelled]);
        for (const [tag, code] of exits)
          await sbx.startBackground(h, request(`exit ${code}`, {}, tag), sig());
        const check = async () => {
          for (const tag of [timeout, cancelled, ...exits.keys()]) {
            const status = await poll("terminal status", async () => {
              const s = await sbx.backgroundStatus(h, { tag }, sig());
              return s.state === "exited" ? s : undefined;
            });
            expect(status.exitCode).toBe(exits.get(tag) ?? null);
            expect(status.timedOut).toBe(tag === timeout ? true : undefined);
          }
        };
        await check();
        await sbx.suspend(h, sig());
        await check();
        expect(JSON.parse(await docker("inspect", h.id))[0].State.Running).toBe(false);
        expect(await sbx.resume(h, { rules: rules() }, sig())).toBe("resumed");
      });

      it("kills only the exact UUIDv7 tag", async () => {
        const ab = newExecTag();
        const abcd = ab.slice(0, -1) + (ab.endsWith("0") ? "1" : "0");
        await sbx.startBackground(h, request("sleep 60", {}, ab), sig());
        await sbx.startBackground(h, request("sleep 60", {}, abcd), sig());
        expect((await sbx.kill(h, { tags: [ab] }, sig())).killed).toEqual([ab]);
        expect((await sbx.backgroundStatus(h, { tag: abcd }, sig())).state).toBe("running");
        expect((await sbx.kill(h, { tags: [abcd] }, sig())).killed).toEqual([abcd]);
      });

      it("never splits a UTF-8 character across tail windows", async () => {
        const tag = newExecTag();
        await sbx.startBackground(h, request("printf '你好世界'; sleep 60", {}, tag), sig());
        await poll("the output", async () => {
          const t = await sbx.backgroundTail(h, { tag, fromByte: 0, maxBytes: 65_536 }, sig());
          return t.stdout === "你好世界" ? t : undefined;
        });
        let from = 0;
        let text = "";
        for (let i = 0; i < 10 && from < 12; i++) {
          const t = await sbx.backgroundTail(h, { tag, fromByte: from, maxBytes: 4 }, sig());
          expect(t.stdout).not.toContain("�");
          text += t.stdout;
          from = t.nextByte;
        }
        expect(text).toBe("你好世界");
        await sbx.kill(h, { tags: [tag] }, sig());
      });

      it("does not acknowledge a frozen command until it can actually stop", async () => {
        const tag = newExecTag();
        await sbx.startBackground(h, request("sleep 60", {}, tag), sig());
        await docker("pause", h.id);
        try {
          expect(await sbx.kill(h, { tags: [tag] }, sig())).toEqual({ killed: [], stopped: [] });
          expect(JSON.parse(await docker("inspect", h.id))[0].State.Paused).toBe(true);
        } finally {
          await docker("unpause", h.id);
        }
        expect((await sbx.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
      });

      it("keeps every tag's record across a suspend: ran or never ran, an exit code and the output", async () => {
        const bg = newExecTag();
        const done = newExecTag();
        const fg = newExecTag();
        await sbx.startBackground(h, request("echo kept; sleep 60", {}, bg), sig());
        const first = await sbx.startBackground(h, request("echo out; exit 3", {}, done), sig());
        await poll("the exit", async () =>
          (await sbx.backgroundStatus(h, { tag: done }, sig())).state === "exited"
            ? true
            : undefined,
        );
        await sbx.exec(h, request("true", {}, fg), sig());
        await sbx.suspend(h, sig());
        expect(JSON.parse(await docker("inspect", h.id))[0].State.Running).toBe(false);
        // a stopped instance runs nothing: whatever ran there has ended, and nothing of the sandbox
        // starts; whether a tag ever ran is read from the proxy's record, a tag that never ran is unknown
        const stopped = {
          [bg]: { state: "exited", exitCode: null },
          [done]: { state: "exited", exitCode: 3 },
          [fg]: { state: "exited", exitCode: 0 },
        };
        for (const [tag, want] of Object.entries(stopped)) {
          expect(await sbx.backgroundStatus(h, { tag }, sig()), tag).toMatchObject(want);
        }
        expect((await sbx.backgroundStatus(h, { tag: newExecTag() }, sig())).state).toBe("unknown");
        expect(await sbx.kill(h, { tags: [bg] }, sig())).toEqual({ killed: [], stopped: [bg] });
        expect(JSON.parse(await docker("inspect", h.id))[0].State.Running).toBe(false);
        expect(await sbx.resume(h, { rules: rules() }, sig())).toBe("resumed");
        for (const [tag, want] of Object.entries(stopped)) {
          expect(await sbx.backgroundStatus(h, { tag }, sig()), tag).toMatchObject(want);
        }
        expect((await sbx.backgroundStatus(h, { tag: newExecTag() }, sig())).state).toBe("unknown");
        // the exit code and the output of a finished command outlive the suspend (the device's own
        // volume); a repeated start of an old tag answers its first time and starts nothing
        expect(
          await sbx.backgroundTail(h, { tag: done, fromByte: 0, maxBytes: 100 }, sig()),
        ).toMatchObject({
          stdout: "out\n",
        });
        const retry = makeProvider({}, ["192.0.2.17/32"]);
        const again = await retry.startBackground(h, request("echo second", {}, done), sig());
        expect(again).toEqual(first);
        expect(
          await sbx.backgroundTail(h, { tag: done, fromByte: 0, maxBytes: 100 }, sig()),
        ).toMatchObject({
          stdout: "out\n",
        });
        await sbx.kill(h, { tags: [bg] }, sig());
      });
    });

    describe("the network of a call", () => {
      let h: SandboxHandle;
      let name: string;
      beforeAll(async () => {
        ({ h, name } = await newDevice(sbx));
      });
      afterAll(async () => {
        await dispose(name);
      });

      const curl = (host: string, port = 8080) =>
        `curl -sS -m 5 -o - -w ' %{http_code}' http://${host}:${port}/`;

      it.each(["stopped", "running", "lost"])(
        "does not wake the sandbox with a pre-suspension ticket (proxy %s)",
        async (proxyState) => {
          const { h: old, name } = await newDevice(sbx);
          const paused = barrier();
          const release = barrier();
          const first = makeProvider({
            afterReservation: async () => {
              paused.resolve();
              await release.promise;
            },
          });
          const delayed = first.resume(old, { rules: rules({ publicNetwork: "open" }) }, sig());
          try {
            try {
              await Promise.race([paused.promise, delayed]);
              if (proxyState !== "lost")
                await sbx.stat(
                  { ...old, networkFence: { token: 2 } },
                  { path: "/workspace", rules: rules() },
                  sig(),
                );
              await sbx.suspend(old, sig());
              if (proxyState === "running") await sbx.kill(old, { tags: [newExecTag()] }, sig());
              if (proxyState === "lost") await docker("rm", "-f", `${name}-egress`);
            } finally {
              release.resolve();
            }
            if (proxyState === "lost")
              await expect(delayed).rejects.toThrow(/stale network policy ticket/i);
            else await expect(delayed).rejects.toMatchObject({ staleFence: true, current: 2 });
            expect((await docker("inspect", "-f", "{{.State.Running}}", name)).trim()).toBe(
              "false",
            );
          } finally {
            await dispose(name);
          }
        },
      );

      it("a confirmed retry first after proxy restart keeps the original launch and stays closed", async () => {
        const { h, name } = await newDevice(sbx);
        let launches = 0;
        const provider = makeProvider({
          beforeLaunch: async () => {
            launches++;
          },
        });
        const current = { ...h, networkFence: { token: 2 } };
        const req = request("sleep 60", { publicNetwork: { allowlist: ["example.org"] } });
        try {
          const first = await provider.startBackground(current, req, sig());
          await docker("stop", "-t", "1", `${name}-egress`);
          expect(await provider.startBackground(current, req, sig())).toEqual(first);
          expect(await provider.startBackground(current, req, sig())).toEqual(first);
          expect(launches).toBe(1);
          expect(
            JSON.parse(
              await docker("exec", `${name}-egress`, "node", "/app/proxy.mjs", "control", "status"),
            ),
          ).toMatchObject({ mode: "allowlist", hosts: [], fence: 2 });
          await expect(provider.startBackground(h, req, sig())).rejects.toMatchObject({
            staleFence: true,
            current: 2,
          });
          await provider.kill(current, { tags: [req.tag] }, sig());
        } finally {
          await dispose(name);
        }
      });

      it("a repeated background tag narrows without a second launch", async () => {
        const { h: old, name } = await newDevice(sbx);
        let launches = 0;
        const provider = makeProvider({
          beforeLaunch: async () => {
            launches++;
          },
        });
        try {
          const req = request("sleep 60", { publicNetwork: "open" });
          const first = await provider.startBackground(old, req, sig());
          const current = { ...old, networkFence: { token: 2 } };
          expect(
            await provider.startBackground(current, { ...req, rules: rules() }, sig()),
          ).toEqual(first);
          expect(launches).toBe(1);
          const stale = () => provider.stat(old, { path: "/workspace", rules: req.rules }, sig());
          await expect(stale()).rejects.toMatchObject({ staleFence: true, current: 2 });
          await docker("stop", "-t", "1", `${name}-egress`);
          await expect(stale()).rejects.toMatchObject({ staleFence: true, current: 2 });
          await provider.kill(current, { tags: [req.tag] }, sig());
        } finally {
          await dispose(name);
        }
      });

      it.each(["beforeReservation", "beforeApply"] as const)(
        "rejects an older generation delayed at %s, even through recovery and replacement",
        async (phase) => {
          const { h: old, name } = await newDevice(sbx, rules({ publicNetwork: "open" }));
          const paused = barrier();
          const release = barrier();
          const first = makeProvider({
            [phase]: async () => {
              paused.resolve();
              await release.promise;
            },
          });
          const open = { path: "/workspace", rules: rules({ publicNetwork: "open" }) };
          const current = { ...old, networkFence: { token: 5 } };
          const status = async () =>
            JSON.parse(
              await docker("exec", `${name}-egress`, "node", "/app/proxy.mjs", "control", "status"),
            );
          try {
            const delayed = first.stat(old, open, sig());
            try {
              await Promise.race([paused.promise, delayed]);
              await sbx.stat(current, { path: open.path, rules: rules() }, sig());
            } finally {
              release.resolve();
            }
            await expect(delayed).rejects.toMatchObject({ staleFence: true, current: 5 });
            expect(await status()).toMatchObject({ mode: "allowlist", hosts: [], fence: 5 });
            await sbx.suspend(current, sig());
            await docker("rm", "-f", `${name}-egress`);
            await expect(first.resume(old, { rules: open.rules }, sig())).rejects.toMatchObject({
              staleFence: true,
              current: 5,
            });
            expect(await status()).toMatchObject({ mode: "allowlist", hosts: [], fence: 5 });
            expect((await docker("inspect", "-f", "{{.State.Running}}", name)).trim()).toBe(
              "false",
            );
            await sbx.stat(current, { path: open.path, rules: rules() }, sig());
            const create = (token: number) =>
              sbx.create({
                name,
                limits: LIMITS,
                rules: rules(),
                fileSystem: { id: name },
                fence: { token },
                signal: sig(),
              });
            await sbx.suspend(current, sig());
            await expect(create(4)).rejects.toMatchObject({ staleFence: true, current: 5 });
            expect(await sbx.resume(current, { rules: rules() }, sig())).toBe("resumed");
            const fresh = await create(6);
            await expect(
              first.stat({ ...fresh, networkFence: { token: 5 } }, open, sig()),
            ).rejects.toMatchObject({ staleFence: true, current: 6 });
            expect(await status()).toMatchObject({ mode: "allowlist", hosts: [], fence: 6 });
          } finally {
            await dispose(name);
          }
        },
      );

      it.each(["stat", "resume"] as const)(
        "fences a recovering %s before its first reservation",
        async (op) => {
          await docker("stop", "-t", "1", `${h.id}-egress`);
          const recovered = barrier();
          const release = barrier();
          const first = makeProvider({
            beforeRecoveryReservation: async () => {
              recovered.resolve();
              await release.promise;
            },
          });
          const open = rules({ publicNetwork: "open" });
          const delayed =
            op === "stat"
              ? first.stat(h, { path: "/workspace", rules: open }, sig())
              : first.resume(h, { rules: open }, sig());
          try {
            await Promise.race([recovered.promise, delayed]);
            await sbx.stat(h, { path: "/workspace", rules: rules() }, sig());
          } finally {
            release.resolve();
          }
          await expect(delayed).rejects.toThrow(/stale/i);
          expect(
            JSON.parse(
              await docker("exec", `${h.id}-egress`, "node", "/app/proxy.mjs", "control", "status"),
            ),
          ).toMatchObject({ mode: "allowlist", hosts: [] });
        },
      );

      it("fences a delayed widening behind a second provider's no-op narrowing", async () => {
        const reserved = barrier();
        const release = barrier();
        const first = makeProvider({
          beforeApply: async () => {
            reserved.resolve();
            await release.promise;
          },
        });
        const req = request("sleep 60");
        await sbx.startBackground(h, req, sig());
        const delayed = first.stat(
          h,
          { path: "/workspace", rules: rules({ publicNetwork: "open" }) },
          sig(),
        );
        try {
          await Promise.race([reserved.promise, delayed]);
          await sbx.stat(h, { path: "/workspace", rules: rules() }, sig());
        } finally {
          release.resolve();
        }
        await expect(delayed).rejects.toThrow(/stale/i);
        expect(
          JSON.parse(
            await docker("exec", `${h.id}-egress`, "node", "/app/proxy.mjs", "control", "status"),
          ),
        ).toMatchObject({ mode: "allowlist", hosts: [] });
        expect((await sbx.backgroundStatus(h, { tag: req.tag }, sig())).state).toBe("running");
        await sbx.kill(h, { tags: [req.tag] }, sig());
      });

      it("retires private access on natural foreground and background exits", async () => {
        for (const bg of [false, true]) {
          const req = request(`printf %s "$http_proxy" >/tmp/old-proxy; ${curl(echoIp)}`, {
            privateHosts: [echoIp],
          });
          if (bg) await sbx.startBackground(h, req, sig());
          else await sbx.exec(h, req, sig());
          const status = await poll("natural exit", async () => {
            const s = await sbx.backgroundStatus(h, { tag: req.tag }, sig());
            return s.state === "exited" ? s : undefined;
          });
          expect(status.network?.privateAccess).toEqual([echoIp]);
          const probe = await sbx.exec(
            h,
            request(`curl -sf -m 2 -x "$(cat /tmp/old-proxy)" http://${echoIp}:8080/`),
            sig(),
          );
          expect(probe.stdout).not.toContain("echo-ok");
        }
      });

      it("a private host is refused and asked, then admitted and reported, per command", async () => {
        const refused = await sbx.exec(h, request(curl(echoIp)), sig());
        expect(refused.stdout).not.toContain("echo-ok");
        expect(refused.network).toEqual({ asks: [echoIp], privateAccess: [] });

        const admitted = await sbx.exec(
          h,
          request(curl(echoIp), { privateHosts: [echoIp] }),
          sig(),
        );
        expect(admitted.stdout).toContain("echo-ok");
        expect(admitted.network).toEqual({ asks: [], privateAccess: [echoIp] });

        // concurrently, a command that lists the host and one that does not: each its own rules
        const [a, b] = await Promise.all([
          sbx.exec(h, request(curl(echoIp), { privateHosts: [echoIp] }), sig()),
          sbx.exec(h, request(curl(echoIp)), sig()),
        ]);
        expect(a.stdout).toContain("echo-ok");
        expect(b.stdout).not.toContain("echo-ok");
        expect(b.network?.asks).toEqual([echoIp]);
      });

      it("a port entry admits that port only", async () => {
        const ok = await sbx.exec(
          h,
          request(curl(echoIp), { privateHosts: [`${echoIp}:8080`] }),
          sig(),
        );
        expect(ok.stdout).toContain("echo-ok");
        const other = await sbx.exec(
          h,
          request(curl(echoIp), { privateHosts: [`${echoIp}:9090`] }),
          sig(),
        );
        expect(other.stdout).not.toContain("echo-ok");
      });

      it("metadata is refused and never asked", async () => {
        const r = await sbx.exec(
          h,
          request("curl -sS -m 3 http://169.254.169.254/ ; echo rc=$?"),
          sig(),
        );
        expect(r.stdout + r.stderr).toMatch(/rc=[1-9]|403|blocked/);
        expect(r.network ?? { asks: [], privateAccess: [] }).toEqual({
          asks: [],
          privateAccess: [],
        });
      });

      it("loopback inside the instance is open: a listener of one command is reached by the next", async () => {
        const tag = newExecTag();
        await sbx.startBackground(
          h,
          request(
            `node -e "require('http').createServer((q,s)=>s.end('loop-ok')).listen(3000,'127.0.0.1')"`,
            {},
            tag,
          ),
          sig(),
        );
        const out = await poll("the listener", async () => {
          const r = await sbx.exec(h, request("curl -s -m 2 http://localhost:3000/"), sig());
          return r.stdout === "loop-ok" ? r.stdout : undefined;
        });
        expect(out).toBe("loop-ok");
        await sbx.kill(h, { tags: [tag] }, sig());
      });

      it("stopping a command revokes its private host even for a later use of its proxy credentials", async () => {
        const tag = newExecTag();
        await sbx.startBackground(
          h,
          request(
            `printf %s "$http_proxy" > /tmp/proxy-used; sleep 60`,
            { privateHosts: [echoIp] },
            tag,
          ),
          sig(),
        );
        const throughPrevious = async () =>
          (
            await sbx.exec(
              h,
              request(`curl -sf -m 2 -x "$(cat /tmp/proxy-used)" http://${echoIp}:8080/`),
              sig(),
            )
          ).stdout;
        await poll("the admitted request", async () =>
          (await throughPrevious()) === "echo-ok" ? true : undefined,
        );
        expect((await sbx.kill(h, { tags: [tag] }, sig())).stopped).toEqual([tag]);
        expect(await throughPrevious()).not.toContain("echo-ok");
      });

      it("a file call puts its rules in force: a narrowing driven by stat ends a running loop's access", async () => {
        const tag = newExecTag();
        await sbx.startBackground(
          h,
          request(
            `while true; do code=$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://${echoIp}:8080/); echo "$code" > /tmp/last-file-code; sleep 0.2; done`,
            { privateHosts: [echoIp] },
            tag,
          ),
          sig(),
        );
        const last = async () =>
          (await sbx.exec(h, request("cat /tmp/last-file-code"), sig())).stdout.trim();
        await poll("the first answer", async () => ((await last()) === "200" ? true : undefined));
        // the same tag's list narrows through a file call of another rules set: public network only
        // (a file call never touches private hosts, so the loop keeps its own) ...
        await sbx.stat(h, { path: "/workspace", rules: rules({ privateHosts: [] }) }, sig());
        expect(await last()).toBe("200");
        // ... and its public network is the latest rules': open is refused by refuseOpenNetwork off,
        // an allowlist is put in force at once
        await sbx.readFile(
          h,
          {
            path: "/workspace/none",
            maxBytes: 10,
            rules: rules({ publicNetwork: { allowlist: ["example.com"] } }),
          },
          sig(),
        );
        const status = JSON.parse(
          await docker("exec", `${h.id}-egress`, "node", "/app/proxy.mjs", "control", "status"),
        );
        expect(status.hosts).toEqual(["example.com"]);
        await sbx.kill(h, { tags: [tag] }, sig());
      });

      it("rejects stale generations and independently checks the replaced instance identity", async () => {
        const { h: old, name: oldName } = await newDevice(sbx);
        try {
          // another holder (a higher fence) recreates the instance under the same name
          const fileSystem = { id: oldName };
          const fresh = await sbx.create({
            fence: { token: 2 },
            name: oldName,
            limits: LIMITS,
            rules: rules(),
            fileSystem,
            signal: sig(),
          });
          expect(fresh.id).toBe(old.id);
          // Replacement can change host interface addresses. Compare the new proxy
          // with itself before and after the stale calls.
          const before = JSON.parse(
            await docker("exec", `${old.id}-egress`, "node", "/app/proxy.mjs", "control", "status"),
          );
          const open = rules({ publicNetwork: { allowlist: ["example.org"] } });
          const spec = {
            name: "test.echo",
            runtime: "node" as const,
            entry: "",
            args: [],
            files: {},
          };
          const calls = [
            () => sbx.ensureService(old, spec, { rules: open }, sig()),
            () => sbx.ensureService(old, spec, { rules: open, ifRunning: true }, sig()),
            () => sbx.exec(old, { ...request("true"), rules: open }, sig()),
            () => sbx.startBackground(old, { ...request("true"), rules: open }, sig()),
            () => sbx.stat(old, { path: "/workspace", rules: open }, sig()),
            () => sbx.readFile(old, { path: "/workspace/x", maxBytes: 5, rules: open }, sig()),
            () =>
              sbx.writeFile(
                old,
                { path: "/workspace/x", bytes: new Uint8Array([1]), rules: open },
                sig(),
              ),
            () => sbx.resume(old, { rules: open }, sig()),
          ];
          for (const call of calls) {
            const r = await call().catch((e: unknown) => e);
            expect(r).toMatchObject({ staleFence: true, current: 2 });
          }
          await expect(
            sbx.stat(
              { ...old, networkFence: { token: 2 } },
              { path: "/workspace", rules: open },
              sig(),
            ),
          ).rejects.toSatisfy(isSandboxGoneError);
          const after = JSON.parse(
            await docker("exec", `${old.id}-egress`, "node", "/app/proxy.mjs", "control", "status"),
          );
          expect(after.digest).toBe(before.digest);
          expect(after.hosts).toEqual(before.hosts);
        } finally {
          await dispose(oldName);
        }
      });

      it("command records survive instance and proxy replacement", async () => {
        const { h: dev, name: devName } = await newDevice(sbx);
        try {
          const tag = newExecTag();
          const fgTag = newExecTag();
          await sbx.exec(dev, request("true", {}, fgTag), sig());
          await sbx.startBackground(dev, request("echo kept; exit 5", {}, tag), sig());
          await poll("the exit", async () =>
            (await sbx.backgroundStatus(dev, { tag }, sig())).state === "exited" ? true : undefined,
          );
          // the instance and proxy go away while their command history, the file
          // system, and the device's records volume with it, stays
          await sbx.destroy(dev, sig(), FENCE);
          const fileSystem = { id: devName };
          const again = await sbx.create({
            fence: { token: 3 },
            name: devName,
            limits: LIMITS,
            rules: rules(),
            fileSystem,
            signal: sig(),
          });
          // the new proxy reads the command history on the device's volume
          expect(await sbx.backgroundStatus(again, { tag }, sig())).toMatchObject({
            state: "exited",
            exitCode: 5,
          });
          expect((await sbx.backgroundStatus(again, { tag: newExecTag() }, sig())).state).toBe(
            "unknown",
          );
          // a foreground tag is known by its marker on the device's volume too, not by the proxy alone
          expect((await sbx.backgroundStatus(again, { tag: fgTag }, sig())).state).toBe("exited");
          // and stopped: read through the proxy alone
          await sbx.suspend(again, sig());
          expect(await sbx.backgroundStatus(again, { tag }, sig())).toMatchObject({
            state: "exited",
            exitCode: 5,
          });
          expect((await sbx.backgroundStatus(again, { tag: fgTag }, sig())).state).toBe("exited");
        } finally {
          await dispose(devName);
        }
      });

      it("refuses outside-sandbox calls and directory-scoped commands it cannot confine", async () => {
        await expect(
          sbx.exec(h, { ...request("true"), rules: { ...rules(), outsideSandbox: true } }, sig()),
        ).rejects.toMatchObject({ name: "SandboxScopeDeniedError" });
        await expect(
          sbx.exec(h, { ...request("true"), rules: rules({ writeRoots: ["/workspace"] }) }, sig()),
        ).rejects.toMatchObject({ name: "SandboxScopeDeniedError" });
        await sbx.exec(h, request("ln -s /tmp /workspace/link-out"), sig());
        await expect(
          sbx.writeFile(
            h,
            {
              path: "/workspace/link-out/escape",
              bytes: new Uint8Array([1]),
              rules: rules({ writeRoots: ["/workspace"] }),
            },
            sig(),
          ),
        ).rejects.toMatchObject({ name: "SandboxScopeDeniedError" });
        expect(await sbx.stat(h, { path: "/tmp/escape", rules: rules() }, sig())).toBeNull();
        await expect(
          sbx.writeFile(
            h,
            {
              path: "/tmp/x",
              bytes: new Uint8Array([1]),
              rules: rules({ writeRoots: ["/workspace"] }),
            },
            sig(),
          ),
        ).rejects.toMatchObject({ name: "SandboxScopeDeniedError" });
      });
    });

    it("answers a gone instance with SandboxGoneError on every work call", async () => {
      const { h, name } = await newDevice(sbx);
      await sbx.destroy(h, sig(), FENCE);
      try {
        for (const call of [
          () => sbx.exec(h, request("true"), sig()),
          () => sbx.startBackground(h, request("true"), sig()),
          () => sbx.backgroundStatus(h, { tag: newExecTag() }, sig()),
          () => sbx.backgroundTail(h, { tag: newExecTag(), fromByte: 0, maxBytes: 10 }, sig()),
          () => sbx.kill(h, { tags: [newExecTag()] }, sig()),
          () => sbx.readFile(h, { path: "/workspace/x", maxBytes: 10, rules: rules() }, sig()),
        ]) {
          expect(isSandboxGoneError(await call().catch((e: unknown) => e))).toBe(true);
        }
        expect(await sbx.resume(h, { rules: rules() }, sig())).toBe("gone");
      } finally {
        await dispose(name);
      }
    });
  },
);
