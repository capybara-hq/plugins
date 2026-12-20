import { randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupTestResources,
  docker,
  dockerAvailable,
  NODE_IMAGE,
  type SocketProxy,
  startFakeGuard,
  startSocketProxy,
  TEST_LABEL,
} from "./docker-env.js";

/**
 * The socket proxy's ACL (spec 2026-12-19 §2.5, capybara-hq/core#2312) on the real HAProxy, in
 * front of a fake guard that echoes what reached it: a request HAProxy allows gets the fake's 200,
 * a refused one HAProxy's 403 and never reaches the backend. Also the source header HAProxy sets
 * and the backend connections it keeps per client. Skipped without Docker.
 */

const RUN = randomUUID().slice(0, 8);

interface Echo {
  conn: number;
  method: string;
  url: string;
  src: string[];
}

interface Reply {
  status: number;
  echo: Echo | undefined;
}

describe.skipIf(!dockerAvailable)("socket proxy ACL (real HAProxy, fake guard)", () => {
  const volume = `cap-test-guard-${RUN}`;
  const network = `cap-test-acl-${RUN}`;
  let guard: { stop(): Promise<void> };
  let proxy: SocketProxy;
  let client: StartedTestContainer;
  let host: string;
  let port: number;

  beforeAll(async () => {
    await Promise.all([
      docker("volume", "create", "--label", `${TEST_LABEL}=${RUN}`, volume),
      docker("network", "create", "--label", `${TEST_LABEL}=${RUN}`, network),
    ]);
    guard = await startFakeGuard(volume);
    proxy = await startSocketProxy({ backendVolume: volume });
    await docker(
      "network",
      "connect",
      "--alias",
      "sandbox-proxy",
      network,
      proxy.container.getId(),
    );
    client = await new GenericContainer(NODE_IMAGE)
      .withNetworkMode(network)
      .withLabels({ [TEST_LABEL]: RUN })
      .withCommand(["node", "-e", "setInterval(() => {}, 1 << 30)"])
      .start();
    const url = new URL(proxy.endpoint.replace(/^tcp:/, "http:"));
    host = url.hostname;
    port = Number(url.port);
  });

  afterAll(async () => {
    await client?.stop();
    await proxy?.stop();
    await guard?.stop();
    await cleanupTestResources(RUN);
  });

  const send = (
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string | string[]>; agent?: Agent } = {},
  ) =>
    new Promise<Reply>((resolve, reject) => {
      const payload =
        opts.body === undefined
          ? undefined
          : Buffer.from(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
      const req = request(
        {
          host,
          port,
          method,
          path,
          agent: opts.agent ?? false,
          headers: {
            ...(payload && {
              "content-type": "application/json",
              "content-length": payload.byteLength,
            }),
            ...opts.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let echo: Echo | undefined;
            if (res.statusCode === 200 && method !== "HEAD") echo = JSON.parse(text) as Echo;
            resolve({ status: res.statusCode ?? 0, echo });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

  const container = (networkMode: string, extra: Record<string, unknown> = {}) => ({
    Image: "x",
    HostConfig: { NetworkMode: networkMode },
    ...extra,
  });

  describe("allowed requests reach the guard", () => {
    it.each([
      ["GET", "/v1.44/version"],
      ["GET", "/_capybara/challenge"],
      ["GET", "/_capybara/attest"],
      ["GET", "/v1.44/containers/cap-device-1-g1/json"],
      ["POST", "/v1.44/containers/cap-device-1-g1/start"],
      ["POST", "/v1.44/containers/cap-device-1-g1/stop?t=5"],
      ["POST", "/v1.44/containers/cap-device-1-g1/kill?signal=SIGKILL"],
      ["POST", "/v1.44/containers/cap-device-1-g1/restart"],
      ["POST", "/v1.44/containers/cap-device-1-g1/pause"],
      ["POST", "/v1.44/containers/cap-device-1-g1/unpause"],
      ["DELETE", "/v1.44/containers/cap-device-1-g1?force=true"],
      ["POST", "/v1.44/exec/0123abcd/start"],
      ["GET", "/v1.44/exec/0123abcd/json"],
      ["GET", "/v1.44/volumes/cap-device-1-w"],
      ["DELETE", "/v1.44/volumes/cap-device-1-w"],
      ["GET", "/v1.44/networks/cap-sandbox"],
      ["GET", "/v1.44/networks/cap-device-1-net"],
      ["DELETE", "/v1.44/networks/cap-device-1-net"],
      ["GET", "/v1.44/images/ghcr.io/capybara-hq/capybara-sandbox:1/json"],
      ["POST", "/v1.44/images/create?fromImage=ghcr.io%2Fcapybara-hq%2Fcapybara-sandbox%3A1"],
    ])("%s %s", async (method, path) => {
      const r = await send(method, path);
      expect(r.status).toBe(200);
      expect(r.echo?.url).toBe(path);
    });

    it.each([
      ["none", container("none")],
      ["the shared network", container("cap-sandbox")],
      ["the instance network", container("cap-device-1-net")],
      [
        "cap- endpoints",
        container("cap-device-1-net", {
          NetworkingConfig: { EndpointsConfig: { "cap-device-1-net": {}, "cap-sandbox": {} } },
        }),
      ],
    ])("container create on %s", async (_label, body) => {
      const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", { body });
      expect(r.status).toBe(200);
    });

    it("network create with a cap- name", async () => {
      const r = await send("POST", "/v1.44/networks/create", {
        body: { Name: "cap-sandbox", Driver: "bridge" },
      });
      expect(r.status).toBe(200);
    });

    it("an exec start upgrades to a tunnel, with the source header set", async () => {
      const tunnel = await new Promise<string>((resolve, reject) => {
        const req = request({
          host,
          port,
          method: "POST",
          path: "/v1.44/exec/0123abcd/start",
          agent: false,
          headers: {
            "content-type": "application/json",
            "content-length": 2,
            connection: "Upgrade",
            upgrade: "tcp",
            "x-capybara-src": "replica-1",
          },
        });
        req.on("error", reject);
        req.on("response", (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
        req.on("upgrade", (_res, socket, head) => {
          const chunks: Buffer[] = [head];
          socket.on("data", (c: Buffer) => chunks.push(c));
          socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          socket.on("error", reject);
        });
        req.end("{}");
      });
      const echo = JSON.parse(tunnel) as Echo;
      expect(echo.url).toBe("/v1.44/exec/0123abcd/start");
      expect(echo.src).toHaveLength(1);
      expect(echo.src[0]).not.toBe("replica-1");
    });

    it("accepts the workspace device label and only the quota driver option", async () => {
      const base = {
        Name: "cap-device-1-ws",
        Labels: { owner: "kernel", device: "cap-device-1", role: "workspace" },
      };
      const create = (options: object) =>
        send("POST", "/v1.44/volumes/create", { body: { ...base, ...options } });
      for (const DriverOpts of [
        { device: "invalid" },
        { o: "invalid" },
        { type: "invalid" },
        { size: "1M", other: "x" },
        { size: "-1M" },
      ]) {
        expect.soft((await create({ DriverOpts })).status).toBe(403);
      }
      for (const options of [
        { Driver: "local" },
        { Driver: "local", DriverOpts: {} },
        { Driver: "quota", DriverOpts: { size: "2048M" } },
      ]) {
        expect.soft((await create(options)).status).toBe(200);
      }
    });

    it("volume and exec creates", async () => {
      expect(
        (await send("POST", "/v1.44/volumes/create", { body: { Name: "cap-device-1-w" } })).status,
      ).toBe(200);
      expect(
        (
          await send("POST", "/v1.44/containers/cap-device-1-g1/exec", {
            body: { Cmd: ["id"] },
          })
        ).status,
      ).toBe(200);
    });
  });

  describe("refused requests never reach the guard", () => {
    it.each([
      // wrong version
      ["GET", "/v1.45/version"],
      ["GET", "/v1.43/containers/cap-device-1-g1/json"],
      ["POST", "/v1.45/containers/cap-device-1-g1/start"],
      ["GET", "/v1.4/version"],
      ["GET", "/v1.440/version"],
      ["GET", "/v2.44/version"],
      // unversioned
      ["GET", "/version"],
      ["GET", "/_ping"],
      ["GET", "/containers/cap-device-1-g1/json"],
      ["POST", "/containers/cap-device-1-g1/start"],
      ["GET", "/networks/cap-sandbox"],
      // _ping is gone even under the version
      ["GET", "/v1.44/_ping"],
      // Capybara routes: exact paths, GET, unversioned, no query
      ["GET", "/_capybara/attest?x=1"],
      ["GET", "/_capybara/attest?"],
      ["GET", "/_capybara/challenge?x=1"],
      ["GET", "/_capybara/challenge?"],
      ["POST", "/_capybara/attest"],
      ["POST", "/_capybara/challenge"],
      ["GET", "/_capybara/attest/"],
      ["GET", "/_capybara/other"],
      ["GET", "/v1.44/_capybara/attest"],
      // network names need the dash
      ["GET", "/v1.44/networks/cap"],
      ["GET", "/v1.44/networks/capx"],
      ["GET", "/v1.44/networks/cap-"],
      ["GET", "/v1.44/networks/capybara-sandbox"],
      ["DELETE", "/v1.44/networks/capx"],
      // listing
      ["GET", "/v1.44/containers/json"],
      ["GET", "/v1.44/containers/json?all=1"],
      ["GET", "/v1.44/networks"],
      ["GET", "/v1.44/networks?filters=%7B%7D"],
      ["GET", "/v1.44/volumes"],
      ["GET", "/v1.44/images/json"],
      // the Engine's own state
      ["GET", "/v1.44/info"],
      ["POST", "/v1.44/containers/cap-device-1-g1/attach"],
    ])("%s %s", async (method, path) => {
      const r = await send(method, path);
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });

    it.each([
      ["/v1.44/version"],
      ["/v1.44/containers/cap-device-1-g1/json"],
      ["/v1.44/networks/cap-sandbox"],
      ["/_capybara/attest"],
    ])("HEAD %s", async (path) => {
      expect((await send("HEAD", path)).status).toBe(403);
    });

    it.each([
      ["cap", container("cap")],
      ["capx", container("capx")],
      ["capybara-sandbox", container("capybara-sandbox")],
      ["capybara_default", container("capybara_default")],
      ["endpoint cap", container("none", { NetworkingConfig: { EndpointsConfig: { cap: {} } } })],
      ["endpoint capx", container("none", { NetworkingConfig: { EndpointsConfig: { capx: {} } } })],
      [
        "endpoint capybara_sandbox among cap- ones",
        container("none", {
          NetworkingConfig: { EndpointsConfig: { "cap-sandbox": {}, capybara_sandbox: {} } },
        }),
      ],
    ])("container create on network %s", async (_label, body) => {
      const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", { body });
      expect(r.status).toBe(403);
    });

    it.each([["cap"], ["capx"], ["cap-"], ["capybara-sandbox"]])(
      "network create named %s",
      async (name) => {
        const r = await send("POST", "/v1.44/networks/create", {
          body: { Name: name, Driver: "bridge" },
        });
        expect(r.status).toBe(403);
      },
    );
  });

  /** A raw request (bytes as given, the write side closed after them): the status and the reply. */
  const raw = (bytes: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const socket = connect(port, host);
      const chunks: Buffer[] = [];
      socket.on("data", (c: Buffer) => chunks.push(c));
      socket.on("error", reject);
      socket.on("close", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0), text });
      });
      socket.end(bytes);
    });

  describe("framing, encoding and dot segments are refused", () => {
    const createLine = "POST /v1.44/containers/create?name=cap-device-1-g1 HTTP/1.1\r\nHost: x\r\n";
    const body = JSON.stringify(container("none"));

    it("an oversized body", async () => {
      const big = JSON.stringify(container("none", { Env: [`X=${"a".repeat(40_000)}`] }));
      const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", { body: big });
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });

    it("an incomplete body (Content-Length past the bytes sent) never opens a guard connection", async () => {
      // Every backend connection gets the next number: a forwarded partial request would open one
      const before = (await send("GET", "/v1.44/version")).echo?.conn as number;
      const r = await raw(
        `${createLine}Content-Type: application/json\r\nContent-Length: ${body.length + 10}\r\nConnection: close\r\n\r\n${body}`,
      );
      // HAProxy waits for the whole body; when the client gives up it closes without an answer
      expect(r.status === 0 || r.status >= 400).toBe(true);
      expect(r.text).not.toContain('"conn"');
      const after = (await send("GET", "/v1.44/version")).echo?.conn as number;
      expect(after).toBe(before + 1);
    });

    it.each([
      ["/v1.44/containers/create?name=cap-device-1-g1"],
      ["/v1.44/containers/cap-device-1-g1/exec"],
      ["/v1.44/volumes/create"],
      ["/v1.44/networks/create"],
    ])("Transfer-Encoding on %s", async (path) => {
      const chunked = `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;
      const r = await raw(
        `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunked}`,
      );
      expect(r.status).toBe(403);
      expect(r.text).not.toContain('"conn"');
    });

    it.each([
      ["GET", "/v1.44/containers/cap-%2e%2e/json"],
      ["GET", "/v1.44/containers/cap-x%2F..%2F..%2Finfo/json"],
      ["GET", "/v1.44/images/x%2F..%2F..%2Finfo/json"],
      ["GET", "/v1.44/images/ghcr.io%2Fa%2Fb/json"],
      ["GET", "/v1.44/networks/cap-%73andbox"],
      ["GET", "/%761.44/version"],
      ["GET", "/v1.44/versio%6e"],
      ["GET", "/_capybara/attes%74"],
      // dot segments in the one multi-segment path (image names)
      ["GET", "/v1.44/images/a/../../info/json"],
      ["GET", "/v1.44/images/a/../b/json"],
      ["GET", "/v1.44/images/a/./b/json"],
      ["GET", "/v1.44/images/a/../json"],
      ["GET", "/v1.44/images/a//b/json"],
      ["GET", "/v1.44/containers/cap-x/../../info"],
    ])("%s %s", async (method, path) => {
      const r = await send(method, path);
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });
  });

  describe("the delete-by-Id row (core#2312 C4b)", () => {
    const ID = "0123456789abcdef".repeat(4);

    it("DELETE of a full 64-hex Id reaches the guard", async () => {
      // The kernel sends force=true&v=false; the query takes no part in path matching
      const path = `/v1.44/containers/${ID}?force=true&v=false`;
      const r = await send("DELETE", path);
      expect(r.status).toBe(200);
      expect(r.echo?.url).toBe(path);
    });

    it.each([
      ["GET", `/v1.44/containers/${ID}`],
      ["POST", `/v1.44/containers/${ID}`],
      ["GET", `/v1.44/containers/${ID}/json`],
      ["POST", `/v1.44/containers/${ID}/start`],
      ["POST", `/v1.44/containers/${ID}/exec`],
      ["DELETE", `/v1.44/containers/${ID.slice(0, 12)}`],
      ["DELETE", `/v1.44/containers/${ID}0`],
      ["DELETE", `/v1.44/containers/${ID.toUpperCase()}`],
      ["DELETE", `/v1.45/containers/${ID}`],
      ["DELETE", `/containers/${ID}`],
    ])("%s %s is refused", async (method, path) => {
      const r = await send(method, path);
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });
  });

  describe("the pause and SecurityOpt rows", () => {
    it.each([
      ["POST", "/v1.44/containers/kernel/pause"],
      ["POST", "/v1.44/containers/capx/pause"],
      ["GET", "/v1.44/containers/cap-device-1-g1/pause"],
      ["DELETE", "/v1.44/containers/cap-device-1-g1/pause"],
      ["POST", "/v1.45/containers/cap-device-1-g1/pause"],
      ["POST", "/containers/cap-device-1-g1/pause"],
    ])("%s %s", async (method, path) => {
      const r = await send(method, path);
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });

    // An inline seccomp profile as the kernel sends it (core#2312 C4a): a JSON object in the string
    const PROFILE = `seccomp=${JSON.stringify({
      defaultAction: "SCMP_ACT_ERRNO",
      syscalls: [{ names: ["read", "write"], action: "SCMP_ACT_ALLOW" }],
    })}`;
    const caps = ["CHOWN", "KILL", "SETGID", "SETUID"];
    const createCaps = async (fields: string) =>
      (
        await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", {
          body: `{"Image":"x","HostConfig":{"NetworkMode":"none",${fields}}}`,
        })
      ).status;
    it.each([
      ["exact", caps, 200],
      ["reordered", [...caps].reverse(), 200],
      ["empty", [], 403],
      ["missing", caps.slice(1), 403],
      ["duplicate", ["KILL", ...caps.slice(1)], 403],
      ["extra", [...caps, "FOWNER"], 403],
      ["extra duplicate", [...caps, "KILL"], 403],
      ["other", ["SETPCAP", ...caps.slice(1)], 403],
      ["wrong case", ["chown", ...caps.slice(1)], 403],
    ] as const)("CapAdd %s", async (_, list, status) => {
      expect(await createCaps(`"CapDrop":["ALL"],"CapAdd":${JSON.stringify(list)}`)).toBe(status);
    });
    it("rejects duplicate capability keys and requires drop ALL with additions", async () => {
      const add = `"CapAdd":${JSON.stringify(caps)}`;
      const drop = '"CapDrop":["ALL"]';
      for (const fields of [
        add,
        `${drop},${add},"capadd":[]`,
        `${drop},${add},"CapDrop":[]`,
        `"CapDrop":["KILL"],${add}`,
      ]) {
        expect(await createCaps(fields)).toBe(403);
      }
    });

    const NNP = "no-new-privileges";

    it.each([
      ["seccomp unconfined", ["seccomp=unconfined"]],
      ["apparmor unconfined", ["apparmor=unconfined"]],
      ["a label option", ["label=disable"]],
      ["no-new-privileges with seccomp unconfined", [NNP, "seccomp=unconfined"]],
      ["seccomp unconfined first", ["seccomp=unconfined", NNP]],
      ["no-new-privileges:false", ["no-new-privileges:false"]],
      ["a seccomp profile path", [NNP, "seccomp=/tmp/profile.json"]],
      ["seccomp:unconfined with a colon", [NNP, "seccomp:unconfined"]],
      ["the profile alone", [PROFILE]],
      ["no-new-privileges alone", [NNP]],
      ["no-new-privileges:true alone", ["no-new-privileges:true"]],
      ["no-new-privileges:true with the profile", ["no-new-privileges:true", PROFILE]],
      ["an extra apparmor entry", [NNP, PROFILE, "apparmor=unconfined"]],
      ["an extra label entry", [NNP, PROFILE, "label=disable"]],
      ["an extra systempaths entry", [NNP, PROFILE, "systempaths=unconfined"]],
      ["a duplicate no-new-privileges", [NNP, NNP, PROFILE]],
      ["a duplicate profile", [NNP, PROFILE, PROFILE]],
      ["two profiles around no-new-privileges", [PROFILE, NNP, PROFILE]],
      ["an empty list", []],
    ])("SecurityOpt with %s", async (_label, opts) => {
      const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", {
        body: { Image: "x", HostConfig: { NetworkMode: "none", SecurityOpt: opts } },
      });
      expect(r.status).toBe(403);
      expect(r.echo).toBeUndefined();
    });

    it("requires the kernel profile when creating on a device network", async () => {
      const create = (SecurityOpt: string[]) =>
        send("POST", "/v1.44/containers/create?name=cap-device-1-g1", {
          body: {
            Image: "sandbox",
            HostConfig: { NetworkMode: "cap-device-1-net", Runtime: "runsc", SecurityOpt },
          },
        });
      // The retired provider sent only the first form. Its replacement must pass on
      // the same network with the same runtime and the kernel's inline profile.
      expect((await create(["no-new-privileges:true"])).status).toBe(403);
      expect((await create([NNP, PROFILE])).status).toBe(200);
    });

    it("a duplicate SecurityOpt key", async () => {
      const opts = JSON.stringify([NNP, PROFILE]);
      const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", {
        body: `{"Image":"x","HostConfig":{"NetworkMode":"none","SecurityOpt":${opts},"SecurityOpt":["seccomp=unconfined"]}}`,
      });
      expect(r.status).toBe(403);
    });

    it.each([
      ["no-new-privileges first", [NNP, PROFILE]],
      ["the profile first", [PROFILE, NNP]],
    ])(
      "SecurityOpt exactly no-new-privileges and the inline profile, %s, passes",
      async (_l, opts) => {
        const r = await send("POST", "/v1.44/containers/create?name=cap-device-1-g1", {
          body: { Image: "x", HostConfig: { NetworkMode: "none", SecurityOpt: opts } },
        });
        expect(r.status).toBe(200);
      },
    );
  });

  describe("the source header", () => {
    it("replaces a client's x-capybara-src with the client address", async () => {
      const script = `
const os = require("node:os");
const ip = Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal).address;
fetch("http://sandbox-proxy:2375/_capybara/challenge", {
  headers: { "x-capybara-src": "replica-1", "X-Capybara-Src": "10.0.0.1" },
}).then(async (r) => console.log(JSON.stringify({ ip, status: r.status, echo: await r.json() })));
`;
      const { output, exitCode } = await client.exec(["node", "-e", script]);
      expect(exitCode).toBe(0);
      const { ip, status, echo } = JSON.parse(output.trim()) as {
        ip: string;
        status: number;
        echo: Echo;
      };
      expect(status).toBe(200);
      expect(echo.src).toEqual([ip]);
    });

    it("sets it on requests from the host as well, dropping a forged copy", async () => {
      const r = await send("GET", "/v1.44/version", {
        headers: { "x-capybara-src": ["replica-1", "replica-2"] },
      });
      expect(r.status).toBe(200);
      expect(r.echo?.src).toHaveLength(1);
      expect(r.echo?.src[0]).toMatch(/^[0-9a-f.:]+$/);
    });
  });

  it("never shares a backend connection between clients, and keeps one per client", async () => {
    const a = new Agent({ keepAlive: true, maxSockets: 1 });
    const b = new Agent({ keepAlive: true, maxSockets: 1 });
    const seen = { a: new Set<number>(), b: new Set<number>() };
    try {
      for (let i = 0; i < 10; i++) {
        for (const [name, agent] of [
          ["a", a],
          ["b", b],
        ] as const) {
          const r = await send("GET", "/v1.44/version", { agent });
          expect(r.status).toBe(200);
          seen[name].add(r.echo?.conn as number);
        }
      }
    } finally {
      a.destroy();
      b.destroy();
    }
    expect(seen.a.size).toBe(1);
    expect(seen.b.size).toBe(1);
    expect([...seen.a].some((c) => seen.b.has(c))).toBe(false);
  });
});
