import {
  DEVICE_SERVICE_FILES_DIGEST_VECTOR,
  DeviceAccessError,
  DeviceOfflineError,
  DeviceRequestNotSentError,
  type DeviceStream,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_SERVICE_ARGV_PROBE, runDeviceServiceConformance } from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import {
  type Connection,
  createDeviceLocalProvider,
  type LocalDeviceHandle,
} from "../src/index.js";
import {
  consentOf,
  fakeDialIn,
  fakeLog,
  memoryStore,
  ROOTS,
  RULES,
  rejection,
  signal,
} from "./fakes.js";

const DEVICE = "dev-1";
const HANDLE: LocalDeviceHandle = { id: DEVICE, roots: ROOTS, generation: "1" };
const DEVICE_DIR = "/home/me/.capybara/devices/dev-1";
const STATE_DIR = `${DEVICE_DIR}/services/tx.echo`;

type Body = Record<string, unknown>;

/**
 * An in-memory machine for the service ops, shaped like capybara-device's supervisor: a service is
 * "running" with the files it was given; every status names its state directory
 * (`<deviceDir>/services/<name>`) and its read-only code directory (`<deviceDir>/svc-files/<name>`),
 * and the entry runs from the code directory (the conformance argv probe answers that path).
 * `codeDir` overrides the reported code directory (invalid answers).
 */
function serviceMachine(opts: { codeDir?: unknown } = {}) {
  const digests = new Set<string>();
  const running = new Map<
    string,
    { startedAt: string; rules: unknown; entry: string; digest?: string | undefined }
  >();
  const codeDirOf = (name: string): unknown =>
    opts.codeDir !== undefined ? opts.codeDir : `${DEVICE_DIR}/svc-files/${name}`;
  const requests: Body[] = [];
  const answer = (body: Body) => {
    requests.push(body);
    const status = (name: string) => {
      const r = running.get(name);
      return {
        name,
        state: r ? "running" : "stopped",
        startedAt: r?.startedAt ?? null,
        stateDir: `${DEVICE_DIR}/services/${name}`,
        codeDir: codeDirOf(name),
        // like capybara-device: a running service names the files it runs
        ...(r?.digest !== undefined && { filesDigest: r.digest }),
      };
    };
    switch (body.op) {
      case "service.ensure": {
        const spec = body.spec as { name: string; entry?: string; files?: Record<string, string> };
        // Like capybara-device: an ifRunning ensure carries only the name and starts nothing.
        if (body.ifRunning === true) {
          if (Object.keys(spec).join() !== "name" || "filesDigest" in body)
            return {
              ok: false,
              error: { kind: "invalid", message: "ifRunning takes a name only" },
            };
          return { ok: true, result: status(spec.name) };
        }
        const digest = body.filesDigest as string | undefined;
        if (!running.has(spec.name) && body.ifRunning !== true) {
          if (spec.files) {
            if (digest) digests.add(digest);
          } else if (!digest || !digests.has(digest))
            return { ok: false, error: { kind: "files_needed", message: "send the files" } };
        }
        if (!running.has(spec.name) && body.ifRunning !== true)
          running.set(spec.name, {
            startedAt: new Date().toISOString(),
            rules: body.rules,
            entry: spec.entry ?? "",
            digest,
          });
        return { ok: true, result: status(spec.name) };
      }
      case "service.stop":
        running.delete(body.name as string);
        return { ok: true, result: null };
      case "service.status":
        return { ok: true, result: status(body.name as string) };
      case "service.request": {
        const r = running.get(body.name as string);
        if (!r) return { ok: false, error: { kind: "error", message: "service is not running" } };
        const asked = Buffer.from(body.body as string, "base64").toString("utf8");
        if (asked === DEVICE_SERVICE_ARGV_PROBE) {
          const argv1 = `${String(codeDirOf(body.name as string))}/${r.entry}`;
          return { ok: true, result: { body: Buffer.from(argv1).toString("base64") } };
        }
        return { ok: true, result: { body: body.body } };
      }
      default:
        return { ok: false, error: { kind: "invalid", message: "unknown" } };
    }
  };
  return { answer, requests, running, digests };
}

/** The handle's generation, committed as its create would (with no limits or fence stored). */
const BINDING = {
  deviceId: DEVICE,
  generation: HANDLE.generation,
  status: "active" as const,
};
const rules = { ...RULES, privateHosts: [] };
const placement = { placementId: "placement", generation: 3 };

function setup(opts: { codeDir?: unknown; bound?: boolean; now?: () => number } = {}) {
  const m = serviceMachine(opts);
  const dial = fakeDialIn((req) => m.answer(req.body as Body));
  const { store, connections, rows } = memoryStore();
  helloWith(connections, ["projects"]);
  if (opts.bound !== false) rows.set(DEVICE, structuredClone(BINDING));
  const provider = createDeviceLocalProvider(
    { dialIn: dial.channel, log: fakeLog().log },
    store,
    opts,
  );
  return { m, dial, provider, store, connections };
}

/** Stores the machine's hello with `features` (what a current capybara-device says). */
function helloWith(connections: Map<string, Connection>, features: Connection["features"]) {
  connections.set(DEVICE, {
    deviceId: DEVICE,
    orgId: "org-1",
    machineId: "machine-1",
    connectionId: "connection-1",
    machineEpoch: 0,
    roots: ROOTS,
    home: "/Users/me",
    sessionIsolation: false,
    features,
    consent: consentOf({ hostServices: true }),
  });
}

const SPEC = {
  name: "tx.echo",
  runtime: "node" as const,
  entry: "echo.mjs",
  args: ["--x"],
  files: { "echo.mjs": new Uint8Array([1, 2, 3]) },
  env: { A: "b" },
};

describe("device-local services", () => {
  it("ensureService sends service.ensure with base64 files and the device network", async () => {
    const { m, provider } = setup();
    const status = await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    expect(status).toMatchObject({ name: "tx.echo", state: "running", stateDir: STATE_DIR });
    expect(m.requests).toHaveLength(2);
    expect(m.requests[0]).not.toHaveProperty("spec.files");
    expect(m.requests[1]).toEqual({
      op: "service.ensure",
      spec: {
        name: "tx.echo",
        entry: "echo.mjs",
        args: ["--x"],
        files: { "echo.mjs": "AQID" },
        env: { A: "b" },
      },
      filesDigest: deviceServiceFilesDigest(SPEC.files),
      rules,
    });
  });

  it("a digest hit starts without sending files", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    await provider.stopService?.(HANDLE, "tx.echo", signal());
    m.requests.length = 0;
    const status = await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    expect(status?.state).toBe("running");
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0]).toMatchObject({ filesDigest: deviceServiceFilesDigest(SPEC.files) });
    expect(m.requests[0]).not.toHaveProperty("spec.files");
  });

  it("the digest sent is the SDK's, on the SDK's pinned vector", async () => {
    const files = Object.fromEntries(
      Object.entries(DEVICE_SERVICE_FILES_DIGEST_VECTOR.files).map(([k, v]) => [
        k,
        new TextEncoder().encode(v),
      ]),
    );
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, { ...SPEC, files }, { rules }, signal());
    expect(m.requests[0]).toMatchObject({ filesDigest: DEVICE_SERVICE_FILES_DIGEST_VECTOR.digest });
  });

  it("ensureService with ifRunning sends only the name and starts nothing", async () => {
    const { m, provider } = setup();
    const status = await provider.ensureService?.(
      HANDLE,
      SPEC,
      { rules, ifRunning: true },
      signal(),
    );
    expect(status?.state).toBe("stopped");
    expect(m.requests).toEqual([
      {
        op: "service.ensure",
        spec: { name: "tx.echo" },
        rules,
        ifRunning: true,
      },
    ]);
  });

  it("never retries contradictory or extended service failures", async () => {
    const { dial, provider } = setup();
    const error = { kind: "files_needed", message: "files" };
    for (const reply of [
      { ok: false, error, result: {} },
      { ok: false, error, extra: 1 },
      { ok: false, error: { ...error, extra: 1 } },
      {
        ok: false,
        error: { kind: "consent_needed", reason: "disabled", message: "no", key: "bad" },
      },
    ]) {
      dial.sent.length = 0;
      dial.state.answer = () => reply;
      await expect(provider.ensureService?.(HANDLE, SPEC, { rules }, signal())).rejects.toThrow(
        /invalid answer/,
      );
      expect(dial.sent).toHaveLength(1);
    }
  });
  it("an ifRunning ensure is never retried with files", async () => {
    const { dial, provider } = setup();
    for (const kind of ["files_needed", "invalid"]) {
      dial.sent.length = 0;
      dial.state.answer = () => ({ ok: false, error: { kind, message: "no" } });
      const e = await rejection(
        provider.ensureService?.(
          HANDLE,
          SPEC,
          { rules, ifRunning: true },
          signal(),
        ) as Promise<unknown>,
      );
      expect(e).toBeInstanceOf(Error);
      expect(dial.sent).toHaveLength(1);
    }
  });

  it("keeps the machine's code directory and the running files' digest in the status", async () => {
    const codeDir = "/home/me/.capybara/devices/dev-1/services/echo/code";
    const { provider } = setup({ codeDir });
    const status = await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    expect(status).toEqual({
      name: "tx.echo",
      state: "running",
      startedAt: expect.any(String),
      stateDir: STATE_DIR,
      codeDir,
      filesDigest: deviceServiceFilesDigest(SPEC.files),
    });
    // an ifRunning ensure (the kernel's look before a launch review) carries it too
    expect(
      await provider.ensureService?.(
        HANDLE,
        { ...SPEC, files: {} },
        { rules, ifRunning: true },
        signal(),
      ),
    ).toHaveProperty("filesDigest", deviceServiceFilesDigest(SPEC.files));
    expect(await provider.serviceStatus?.(HANDLE, "tx.echo", signal())).toHaveProperty(
      "codeDir",
      codeDir,
    );
  });

  it("refuses a code directory that is not an absolute path", async () => {
    for (const codeDir of ["code", 7, "/a\0b"]) {
      const { provider } = setup({ codeDir });
      const e = await rejection(
        provider.serviceStatus?.(HANDLE, "tx.echo", signal()) as Promise<unknown>,
      );
      expect((e as Error).message).toMatch(/invalid service status/);
    }
  });

  it.each([
    { host: false, size: 64 * 1024 * 1024, capacity: 16 * 1024 * 1024 },
    { host: true, size: 200 * 1024, capacity: 128 * 1024 },
  ])(
    "stages $size bytes within $capacity-byte frames after a digest miss",
    async ({ host, size, capacity }) => {
      let time = 0;
      const { m, dial, provider, connections } = setup({ now: () => time });
      if (host) {
        helloWith(connections, ["networkReport", "projects", "hostServices"]);
        dial.state.capacity = capacity;
      }
      const bytes = new Uint8Array(size).fill(7);
      bytes[size - 1] = 42;
      const files = { "echo.mjs": bytes };
      const digest = deviceServiceFilesDigest(files);
      const abort = signal();
      let offset = 0;
      let id: unknown;
      dial.state.answer = (req) => {
        const body = req.body as Body;
        expect(req.expectedConnectionId).toBe("connection-1");
        expect(req.signal).toBe(abort);
        expect(req.timeoutMs).toBe(60_000 - time);
        time += 10;
        const frame = { type: "req", id: "0".repeat(36), deadlineMs: req.timeoutMs, body };
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(capacity);
        expect(body.filesDigest).toBe(digest);
        if (body.op === "service.upload") {
          expect(m.requests).toHaveLength(1);
          id ??= body.id;
          expect(typeof id).toBe("string");
          expect(body).toMatchObject({ id, name: SPEC.name, offset, total: size });
          const part = Buffer.from(body.data as string, "base64");
          expect(part.length).toBeGreaterThan(0);
          expect(part.equals(bytes.subarray(offset, offset + part.length))).toBe(true);
          offset += part.length;
          return { ok: true, result: { id, next: offset } };
        }
        expect(body.op).toBe("service.ensure");
        expect(body).not.toHaveProperty("spec.files");
        if (host) {
          expect(body).toMatchObject({ host: true, placement });
          expect(body).not.toHaveProperty("spec.env");
        }
        if (body.upload) {
          expect(offset).toBe(size);
          expect(body.upload).toEqual({ id, files: [["echo.mjs", size]] });
          m.digests.add(digest);
        }
        return m.answer(body);
      };
      const spec = { ...SPEC, files, ...(host && { host: true as const }) };
      const result = await provider.ensureService?.(
        HANDLE,
        spec,
        host ? { rules, placement } : { rules },
        abort,
      );
      expect(result).toMatchObject({ state: "running", filesDigest: digest });
      expect(m.requests).toHaveLength(2);
      expect(m.requests[0]).not.toHaveProperty("upload");
      expect(m.requests[1]).toEqual({
        ...m.requests[0],
        upload: { id, files: [["echo.mjs", size]] },
      });
      expect(dial.sent.length).toBeGreaterThan(3);
    },
  );

  it("refuses a combined total one byte above 64 MiB before the cache probe", async () => {
    const { dial, provider } = setup();
    const files = { "echo.mjs": new Uint8Array(1), "data.bin": new Uint8Array(64 * 1024 * 1024) };
    await expect(
      provider.ensureService?.(HANDLE, { ...SPEC, files }, { rules }, signal()),
    ).rejects.toThrow(/67108865.*reduce.*67108864/i);
    expect(dial.ops()).toEqual([]);
  });

  it("preflights UTF-8 probe and manifest metadata before sending their bytes", async () => {
    const { dial, provider } = setup();
    dial.state.capacity = 65536;
    const start = (spec: typeof SPEC) =>
      provider.ensureService?.(HANDLE, spec, { rules }, signal());
    await expect(start({ ...SPEC, args: ["例".repeat(24000)] })).rejects.toThrow(/frame.*reduce/i);
    expect(dial.sent).toHaveLength(0);
    const files = {
      ...SPEC.files,
      ...Object.fromEntries(
        Array.from({ length: 400 }, (_, i) => [i + "a".repeat(180), new Uint8Array(1)]),
      ),
    };
    await expect(start({ ...SPEC, files })).rejects.toThrow(/frame.*reduce/i);
    expect(dial.ops()).toEqual(["service.ensure"]);
  });

  it.each([
    ["disconnect", /offline|not connected/i],
    ["replacement", /offline|not connected|changed/i],
    ["wrong id", /invalid answer/i],
    ["wrong offset", /invalid answer/i],
    ["refused", /needs the service files/i],
    ["abort", /cancelled/i],
    ["deadline", /deadline|timed out/i],
  ] as const)("stops staging before launch on %s", async (failure, message) => {
    let time = 0;
    const { m, dial, provider, connections } = setup({ now: () => time });
    const controller = new AbortController();
    dial.state.capacity = 128 * 1024;
    const size = 200 * 1024;
    const files = { "echo.mjs": new Uint8Array(size) };
    dial.state.answer = ({ body: raw }) => {
      const body = raw as Body;
      if (body.op !== "service.upload") return m.answer(body);
      const next = Number(body.offset) + Buffer.byteLength(body.data as string, "base64");
      if (failure === "disconnect") connections.delete(DEVICE);
      if (failure === "replacement") {
        const connection = connections.get(DEVICE);
        if (connection) connections.set(DEVICE, { ...connection, connectionId: "other" });
      }
      if (failure === "refused")
        return { ok: false, error: { kind: "files_needed", message: "retry" } };
      if (next === size) {
        if (failure === "abort") controller.abort(new Error("cancelled"));
        if (failure === "deadline") time = 60_000;
      }
      return {
        ok: true,
        result: {
          id: failure === "wrong id" ? "other" : body.id,
          next: failure === "wrong offset" ? next - 1 : next,
        },
      };
    };
    await expect(
      provider.ensureService?.(HANDLE, { ...SPEC, files }, { rules }, controller.signal),
    ).rejects.toThrow(message);
    const chunks = failure === "abort" || failure === "deadline" ? 3 : 1;
    expect(dial.ops()).toEqual(["service.ensure", ...Array(chunks).fill("service.upload")]);
  });

  it("only settles a stop on an explicit null result without an error", async () => {
    const { dial, provider } = setup();
    for (const reply of [
      { ok: true },
      { ok: true, error: { kind: "error", message: "failed" } },
      { ok: true, result: null, error: null },
      { ok: true, result: {} },
      { ok: true, result: null, extra: true },
    ]) {
      dial.state.answer = () => reply;
      await expect(provider.stopService?.(HANDLE, SPEC.name, signal())).rejects.toThrow(
        /invalid answer/,
      );
    }
    dial.state.answer = () => ({ ok: true, result: null });
    await expect(provider.stopService?.(HANDLE, SPEC.name, signal())).resolves.toBeUndefined();
  });

  it("checks the requested service and the exact status for both ensure and status", async () => {
    const { dial, provider } = setup();
    const stopped = { name: SPEC.name, state: "stopped", startedAt: null, stateDir: STATE_DIR };
    for (const reply of [
      { ok: true, result: stopped, error: { kind: "error", message: "failed" } },
      ...[
        { extra: true },
        { name: "tx.other" },
        { stateDir: "relative" },
        { state: "running" },
        { state: "running", startedAt: "bad" },
        { startedAt: new Date().toISOString() },
        { filesDigest: deviceServiceFilesDigest(SPEC.files) },
        { state: "running", startedAt: new Date().toISOString(), filesDigest: "bad" },
      ].map((over) => ({ ok: true, result: { ...stopped, ...over } })),
    ]) {
      dial.state.answer = () => reply;
      await expect(provider.ensureService?.(HANDLE, SPEC, { rules }, signal())).rejects.toThrow(
        /invalid/,
      );
      await expect(provider.serviceStatus?.(HANDLE, SPEC.name, signal())).rejects.toThrow(
        /invalid/,
      );
    }
  });

  it("requires a single canonical base64 body in a successful service request", async () => {
    const { dial, provider } = setup();
    const request = () =>
      provider.serviceRequest?.(HANDLE, SPEC.name, new Uint8Array(), {
        signal: signal(),
        timeoutMs: 1000,
      });
    for (const reply of [
      { ok: true, result: { body: "" }, error: {} },
      ...[
        {},
        { body: 7 },
        { body: "", extra: true },
        ...["!!!!", "AQ", "Af==", "AQ==\n", "_w=="].map((body) => ({ body })),
      ].map((result) => ({ ok: true, result })),
    ]) {
      dial.state.answer = () => reply;
      await expect(request()).rejects.toThrow(/invalid answer/);
    }
    dial.state.answer = () => ({ ok: true, result: { body: "" } });
    await expect(request()).resolves.toEqual(new Uint8Array());
  });

  it("leaves lease timing to the endpoints and covers the kernel dispatch budget", async () => {
    const { dial, store } = setup();
    const provider = createDeviceLocalProvider(
      { dialIn: dial.channel, log: fakeLog().log },
      store,
      {
        now: () => {
          throw new Error("unexpected relay clock read");
        },
      },
    );
    const ack = { service: "browser.browser", epoch: "epoch-1", revision: 1 };
    const snapshot = { ...ack, expiresAt: 1, scopes: [] };
    const signal = new AbortController().signal;
    dial.state.answer = () => ({ ok: true, result: ack });
    await expect(provider.syncServiceNetwork?.(HANDLE, snapshot, signal)).resolves.toEqual(ack);
    expect(dial.sent[0]?.timeoutMs).toBeGreaterThan(40_000);
    expect(dial.sent[0]?.signal).toBe(signal);
    expect(dial.sent[0]?.body).toEqual({ op: "service.network", ...snapshot });
  });

  it("relays kernel scopes and routes separately and fences receipts", async () => {
    const { connections, dial, provider } = setup();
    helloWith(connections, ["projects"]);
    const route = { conversationId: "a", scopeId: "01900000-0000-7000-8000-000000000001" };
    const ack = { service: "browser.browser", epoch: "epoch-1", revision: 1 };
    const snapshot = {
      ...ack,
      expiresAt: Date.now() + 50_000,
      scopes: [
        {
          ...route,
          idleExpiresAt: Date.now() + 30 * 60_000,
          hosts: ["10.77.0.2:8080"],
          loopbackPorts: [{ port: 8808, expiresAt: Date.now() + 30_000 }],
        },
      ],
    };
    const sync = (input = snapshot) => provider.syncServiceNetwork?.(HANDLE, input, signal());
    const calls: unknown[] = [];
    dial.state.answer = (req) => {
      calls.push(req.body);
      return { ok: true, result: ack };
    };
    await expect(sync({ ...snapshot, expiresAt: -1 })).rejects.toThrow();
    await expect(sync({ ...snapshot, epoch: "stale" })).rejects.toThrow();
    await expect(
      sync({
        ...snapshot,
        scopes: [{ ...route, idleExpiresAt: 0, hosts: ["10.77.0.2:8080"], loopbackPorts: [] }],
      }),
    ).rejects.toThrow();
    await expect(
      sync({
        ...snapshot,
        scopes: [{ ...route, idleExpiresAt: 1, hosts: ["*:80"], loopbackPorts: [] }],
      }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
    await expect(sync()).resolves.toEqual(ack);
    expect(calls).toEqual([{ op: "service.network", ...snapshot }]);
    expect(dial.sent[0]?.timeoutMs).toBe(60_000);
    dial.state.answer = () => ({ ok: true, result: { ...ack, revision: 2 } });
    await expect(sync()).rejects.toThrow();
    dial.state.answer = () => {
      helloWith(connections, ["projects"]);
      Object.assign(connections.get(DEVICE) ?? {}, { connectionId: "new" });
      return { ok: true, result: ack };
    };
    await expect(sync()).rejects.toThrow();
    dial.state.answer = (req) => {
      calls.push(req.body);
      return { ok: true, result: { body: "" } };
    };
    const opts = { route, timeoutMs: 1000, signal: signal() };
    await expect(
      provider.serviceRequest?.(HANDLE, ack.service, new Uint8Array(), {
        ...opts,
        admission: {} as never,
      }),
    ).rejects.toThrow();
    await provider.serviceRequest?.(HANDLE, ack.service, new Uint8Array(), opts);
    expect(calls.at(-1)).toEqual({
      op: "service.request",
      name: ack.service,
      body: "",
      timeoutMs: 1000,
      route,
    });
  });

  it("rejects a host consent refusal on a scoped request without replay", async () => {
    const { provider, dial } = setup();
    const name = "browser.browser";
    const route = { conversationId: "a", scopeId: "01900000-0000-7000-8000-000000000001" };
    dial.state.answer = () => ({
      ok: false,
      error: {
        kind: "consent_needed",
        reason: "disabled",
        message: "disabled",
        key: name,
        digest: deviceServiceFilesDigest(SPEC.files),
      },
    });
    await expect(
      provider.serviceRequest?.(HANDLE, name, new Uint8Array(), {
        route,
        timeoutMs: 1000,
        signal: signal(),
      }),
    ).rejects.toThrow(/invalid answer/);
    expect(dial.ops()).toEqual(["service.request"]);
  });

  it("serviceRequest decodes the reply body", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    const out = await provider.serviceRequest?.(HANDLE, "tx.echo", new Uint8Array([9, 8]), {
      timeoutMs: 1234,
      signal: signal(),
    });
    expect([...(out ?? [])]).toEqual([9, 8]);
    expect(m.requests.at(-1)).toEqual({
      op: "service.request",
      name: "tx.echo",
      body: "CQg=",
      timeoutMs: 1234,
    });
  });

  it("stops only the original host placement and verifies its receipt on the admitted socket", async () => {
    const { connections, provider, dial } = setup();
    const stop = {
      service: "local-agents.agents",
      placementId: "01900000-0000-7000-8000-000000000001",
      machineId: "01900000-0000-7000-8000-000000000002",
    };
    const other = "01900000-0000-7000-8000-000000000003";
    const connection = connections.get(DEVICE);
    if (!connection) throw new Error("missing connection");
    const bind = (machineId: string, connectionId: string) =>
      connections.set(DEVICE, { ...connection, machineId, connectionId });
    const run = (input = stop) => {
      dial.sent.length = 0;
      return provider.stopHostService?.(HANDLE, input, signal());
    };
    bind(stop.machineId, "original");
    dial.state.answer = () => ({ ok: true, result: stop });
    await expect(run()).resolves.toEqual(stop);
    expect(dial.ops()).toEqual(["service.stopHost"]);
    expect(dial.sent[0]?.body).toEqual({ op: "service.stopHost", ...stop });
    expect(dial.sent[0]?.expectedConnectionId).toBe("original");
    for (const result of [
      {},
      { ...stop, service: "other.service" },
      { ...stop, machineId: other },
      { ...stop, placementId: other },
      { ...stop, generation: 3 },
    ]) {
      dial.state.answer = () => ({ ok: true, result });
      await expect(run()).rejects.toThrow(/invalid answer/);
      expect(dial.ops()).toEqual(["service.stopHost"]);
    }
    dial.state.answer = () => ({
      ok: false,
      error: { kind: "unsupported", message: "unknown placement" },
    });
    await expect(run()).rejects.toThrow();
    expect(dial.ops()).toEqual(["service.stopHost"]);
    for (const [machineId, connectionId] of [
      [other, "original"],
      [stop.machineId, "replacement"],
    ] as const) {
      bind(stop.machineId, "original");
      dial.state.answer = () => {
        bind(machineId, connectionId);
        return { ok: true, result: stop };
      };
      await expect(run()).rejects.toThrow();
      expect(dial.ops()).toEqual(["service.stopHost"]);
    }
    bind(stop.machineId, "original");
    dial.state.answer = () => {
      throw new DeviceOfflineError(DEVICE);
    };
    await expect(run()).rejects.toBeInstanceOf(DeviceOfflineError);
    expect(dial.ops()).toEqual(["service.stopHost"]);
    bind(stop.machineId, "");
    await expect(run()).rejects.toThrow();
    expect(dial.sent).toEqual([]);
    bind(other, "new");
    await expect(run()).rejects.toThrow();
    expect(dial.sent).toEqual([]);
    bind(stop.machineId, "original");
    await expect(run({ ...stop, placementId: "" })).rejects.toThrow();
    expect(dial.sent).toEqual([]);
  });

  it("serviceStatus and stopService send their ops", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, { rules }, signal());
    expect((await provider.serviceStatus?.(HANDLE, "tx.echo", signal()))?.state).toBe("running");
    await provider.stopService?.(HANDLE, "tx.echo", signal());
    expect(m.requests.map((r) => r.op)).toEqual([
      "service.ensure",
      "service.ensure",
      "service.status",
      "service.stop",
    ]);
    expect(m.running.size).toBe(0);
  });

  it("openStream delegates to ctx.dialIn.openStream with { service }", async () => {
    const { dial, provider } = setup();
    const stream = {} as DeviceStream;
    dial.state.openStream = async () => stream;
    const s = signal();
    expect(await provider.openStream?.(HANDLE, { service: "tx.echo" }, s)).toBe(stream);
    expect(dial.streams).toEqual([
      {
        expectedConnectionId: "connection-1",
        deviceId: DEVICE,
        body: { service: "tx.echo" },
        signal: s,
      },
    ]);
  });

  it("an offline machine surfaces DeviceOfflineError unchanged", async () => {
    const { dial, provider } = setup();
    dial.state.answer = () => {
      throw new DeviceOfflineError(DEVICE);
    };
    dial.state.openStream = async () => {
      throw new DeviceOfflineError(DEVICE);
    };
    const e1 = await rejection(
      provider.ensureService?.(HANDLE, SPEC, { rules }, signal()) as Promise<unknown>,
    );
    expect(e1).toBeInstanceOf(DeviceOfflineError);
    const e2 = await rejection(
      provider.openStream?.(HANDLE, { service: "tx.echo" }, signal()) as Promise<unknown>,
    );
    expect(e2).toBeInstanceOf(DeviceOfflineError);
  });

  it("maps denied, invalid and other machine failures", async () => {
    const { dial, provider } = setup();
    const cases: [string, RegExp, RegExp][] = [
      ["denied", /ScopeDenied/, /not yours/],
      ["invalid", /ToolError|Refused/, /refused the service.status request: bad name/],
      ["error", /ToolError/, /boom.*check the service and retry/],
    ];
    for (const [kind, name, message] of cases) {
      const text = kind === "denied" ? "not yours" : kind === "invalid" ? "bad name" : "boom";
      dial.state.answer = () => ({ ok: false, error: { kind, message: text } });
      const e = await rejection(
        provider.serviceStatus?.(HANDLE, "tx.echo", signal()) as Promise<unknown>,
      );
      expect((e as Error).message).toMatch(message);
      expect((e as Error).name + (e as Error).constructor.name).toMatch(name);
    }
  });

  it("caps a machine's long message in service-op errors", async () => {
    const { dial, provider } = setup();
    const long = "x".repeat(10_000);
    for (const kind of ["unsupported", "denied", "invalid", "error"]) {
      dial.state.answer = () => ({ ok: false, error: { kind, message: long } });
      const e = (await rejection(
        provider.serviceStatus?.(HANDLE, "tx.echo", signal()) as Promise<unknown>,
      )) as Error;
      expect(e.message.length, kind).toBeLessThan(2300);
      expect(e.message).toContain("… (cut)");
    }
  });

  it("a service call of an older generation is gone before anything is sent", async () => {
    const { m, provider } = setup();
    const older = { ...HANDLE, generation: "0" } as LocalDeviceHandle;
    await expect(
      provider.serviceRequest?.(older, SPEC.name, new Uint8Array(), {
        signal: signal(),
        timeoutMs: 100,
      }),
    ).rejects.toThrow("no longer holds this instance generation");
    await expect(provider.serviceStatus?.(older, SPEC.name, signal())).rejects.toThrow(
      "no longer holds this instance generation",
    );
    expect(m.requests).toEqual([]);
    await provider.stopService?.(HANDLE, SPEC.name, signal());
    expect(m.requests.at(-1)).toMatchObject({ op: "service.stop" });
  });

  it("forwards host on ensure and sends no env", async () => {
    const { m, provider, connections } = setup();
    helloWith(connections, ["networkReport", "projects", "hostServices"]);
    const host = { ...SPEC, host: true as const };
    const status = await provider.ensureService?.(HANDLE, host, { rules, placement }, signal());
    expect(status?.state).toBe("running");
    const sent = {
      op: "service.ensure",
      spec: { name: "tx.echo", entry: "echo.mjs", args: ["--x"] },
      filesDigest: deviceServiceFilesDigest(SPEC.files),
      rules,
      host: true,
      placement,
    };
    expect(m.requests).toEqual([
      sent,
      { ...sent, spec: { ...sent.spec, files: { "echo.mjs": "AQID" } } },
    ]);
  });

  it("starts a host service on a stored connection that announced hostServices", async () => {
    const { m, provider, store, connections } = setup();
    helloWith(connections, ["networkReport", "projects", "hostServices"]);
    // the stored connection is read back and written again, as every later change does
    const stored = (await store.state(DEVICE)).connection;
    expect(stored?.features).toEqual(["networkReport", "projects", "hostServices"]);
    connections.clear();
    await store.change(DEVICE, () => ({ result: null, ...(stored && { connection: stored }) }));
    expect((await store.state(DEVICE)).connection?.features).toContain("hostServices");
    const status = await provider.ensureService?.(
      HANDLE,
      { ...SPEC, host: true },
      { rules, placement },
      signal(),
    );
    expect(status?.state).toBe("running");
    expect(m.requests[0]).toMatchObject({ op: "service.ensure", host: true });
  });

  it("refuses a host start on a machine that did not announce hostServices, sending nothing", async () => {
    const { m, provider, connections } = setup();
    const hellos: (Connection["features"] | undefined)[] = [undefined, ["networkReport"]];
    for (const features of hellos) {
      connections.clear();
      if (features) helloWith(connections, features);
      const e = await rejection(
        provider.ensureService?.(
          HANDLE,
          { ...SPEC, host: true },
          { rules, placement },
          signal(),
        ) as Promise<unknown>,
      );
      // the kernel's code for a device that cannot run host services, passed on as is
      if (!features) {
        expect(e).toBeInstanceOf(DeviceOfflineError);
        continue;
      }
      expect(e).toBeInstanceOf(DeviceAccessError);
      expect(e).toMatchObject({
        name: "DeviceAccessError",
        code: "capability_missing",
        message: expect.stringMatching(/update capybara-device/),
      });
    }
    expect(m.requests).toEqual([]);
  });

  it("an ifRunning ensure of a host spec sends the name only, whatever the machine announced", async () => {
    const { m, provider, connections } = setup();
    helloWith(connections, ["networkReport"]);
    const status = await provider.ensureService?.(
      HANDLE,
      { ...SPEC, host: true },
      { rules, ifRunning: true },
      signal(),
    );
    expect(status?.state).toBe("stopped");
    expect(m.requests).toEqual([
      {
        op: "service.ensure",
        spec: { name: "tx.echo" },
        rules,
        ifRunning: true,
      },
    ]);
  });
  it("requires placement only on a host start and rejects outside-sandbox rules", async () => {
    const { provider, connections, m } = setup();
    helloWith(connections, ["hostServices"]);
    const host = { ...SPEC, host: true as const };
    for (const [spec, opts] of [
      [host, { rules }],
      [SPEC, { rules, placement }],
      [host, { rules, placement, ifRunning: true }],
      [host, { rules, placement: { ...placement, generation: 0 } }],
      [SPEC, { rules: { ...rules, outsideSandbox: true } }],
      [SPEC, { rules: RULES }],
    ] as const)
      await expect(provider.ensureService?.(HANDLE, spec, opts, signal())).rejects.toThrow();
    expect(m.requests).toEqual([]);
  });

  it("rejects mismatched, incomplete and extended host refusal identities", async () => {
    const { provider, dial, connections } = setup();
    helloWith(connections, ["hostServices"]);
    const base = { kind: "consent_needed", reason: "disabled", message: "no" };
    const full = { ...base, key: SPEC.name, digest: deviceServiceFilesDigest(SPEC.files) };
    for (const error of [
      base,
      { ...full, key: "wrong.host" },
      { ...full, digest: "wrong" },
      { ...full, extra: true },
    ]) {
      dial.state.answer = () => ({ ok: false, error });
      await expect(
        provider.ensureService?.(HANDLE, { ...SPEC, host: true }, { rules, placement }, signal()),
      ).rejects.toThrow(/invalid answer/);
    }
    dial.state.answer = () => ({ ok: false, error: full });
    await expect(provider.ensureService?.(HANDLE, SPEC, { rules }, signal())).rejects.toThrow(
      /invalid answer/,
    );
    expect(dial.sent).toHaveLength(5);
  });

  it("passes strict host consent refusals and retries only files_needed", async () => {
    const { provider, dial, connections } = setup();
    helloWith(connections, ["hostServices"]);
    for (const reason of ["disabled", "unreadable", "pending"]) {
      dial.state.answer = () => ({
        ok: false,
        error: {
          kind: "consent_needed",
          reason,
          message: "no",
          key: SPEC.name,
          digest: deviceServiceFilesDigest(SPEC.files),
        },
      });
      const failure = provider.ensureService?.(
        HANDLE,
        { ...SPEC, host: true },
        { rules, placement },
        signal(),
      );
      if (reason === "pending") await expect(failure).rejects.toThrow(/invalid answer/);
      else
        await expect(failure).rejects.toMatchObject({
          code: "host_consent_missing",
          details: { reason },
        });
    }
    dial.state.answer = () => ({ ok: false, error: { kind: "invalid", message: "bad request" } });
    await expect(provider.ensureService?.(HANDLE, SPEC, { rules }, signal())).rejects.toThrow();
    expect(dial.sent).toHaveLength(4);
  });

  it("translates a withdrawn switch on a request without replaying or trusting refusal metadata", async () => {
    const { provider, connections, dial } = setup();
    helloWith(connections, ["hostServices"]);
    const name = "local-agents.agents";
    const admission = {
      service: "local-agents.agents",
      treeId: "tree",
      placementId: placement.placementId,
      orgId: "org-1",
      deviceId: DEVICE,
      accountId: "a",
      conversationId: "c",
      initiator: "person",
      agent: "claude",
      mode: "manual",
      modeDigest: "a".repeat(64),
      root: "/work",
      cwd: "/work",
      action: { kind: "launch", messageId: "m" },
    } as const;
    await provider.ensureService?.(
      HANDLE,
      { ...SPEC, name, host: true },
      { rules, placement },
      signal(),
    );
    const refusal = {
      kind: "consent_needed",
      message: "disabled",
      key: name,
      digest: deviceServiceFilesDigest(SPEC.files),
      reason: "disabled",
    };
    const request = (error: object, admit: boolean) => {
      dial.sent.length = 0;
      dial.state.answer = () => ({ ok: false, error });
      return provider.serviceRequest?.(HANDLE, name, new Uint8Array([1]), {
        signal: signal(),
        timeoutMs: 5000,
        ...(admit && { admission }),
      });
    };
    for (const admit of [true, false]) {
      for (const reason of ["disabled", "unreadable"]) {
        await expect(request({ ...refusal, reason }, admit)).rejects.toMatchObject({
          code: "host_consent_missing",
          details: { reason },
        });
        expect(dial.ops()).toEqual(["service.request"]);
      }
      for (const failure of [
        { ...refusal, key: "wrong.name" },
        { ...refusal, digest: `sha256:${"A".repeat(64)}` },
        { ...refusal, digest: `sha256:${"a".repeat(65)}` },
        { ...refusal, digest: "short" },
        { ...refusal, extra: true },
        { ...refusal, reason: "pending" },
      ]) {
        await expect(request(failure, admit)).rejects.toThrow(/invalid answer/);
        expect(dial.ops()).toEqual(["service.request"]);
      }
    }
  });
  it.each(["person", "agent"] as const)(
    "relays trusted %s admission separately and refuses a different identity",
    async (initiator) => {
      const { connections, dial, provider } = setup();
      helloWith(connections, ["hostServices"]);
      dial.state.answer = () => ({ ok: true, result: { body: "AQ==" } });
      const admission = {
        service: "local-agents.agents",
        treeId: "tree",
        placementId: "p",
        orgId: "org-1",
        deviceId: DEVICE,
        accountId: "a",
        conversationId: "c",
        initiator,
        agent: "claude",
        mode: "manual",
        modeDigest: "a".repeat(64),
        root: "/work",
        cwd: "/work",
        action: { kind: "launch", messageId: "m" },
      } as const;
      const opts = { admission, timeoutMs: 1000, signal: signal() };
      const body = new Uint8Array([1]);
      await provider.serviceRequest?.(HANDLE, admission.service, body, opts);
      expect(dial.sent[0]?.body).toEqual({
        op: "service.request",
        name: admission.service,
        body: "AQ==",
        timeoutMs: 1000,
        admission,
      });
      dial.state.answer = () => ({
        ok: false,
        error: {
          kind: "answer_not_sent",
          message: "The answer was cancelled before dispatch.",
        },
      });
      await expect(
        provider.serviceRequest?.(HANDLE, admission.service, body, opts),
      ).rejects.not.toBeInstanceOf(DeviceRequestNotSentError);
      if (initiator === "person") {
        const action = {
          kind: "answer",
          turnId: "m",
          requestId: "r",
          optionId: "yes",
          decision: "allow",
          route: "web",
        } as const;
        await expect(
          provider.serviceRequest?.(HANDLE, admission.service, body, {
            ...opts,
            admission: { ...admission, action },
          }),
        ).rejects.toBeInstanceOf(DeviceRequestNotSentError);
      }
      for (const override of [
        { deviceId: "other" },
        { orgId: "other" },
        {
          deadline: {
            lineageId: "grant",
            revision: 1,
            remainingMs: 30000,
            expiresAt: Date.now() + 30000,
          },
        },
      ]) {
        await expect(
          provider.serviceRequest?.(HANDLE, admission.service, body, {
            ...opts,
            admission: { ...admission, ...override },
          }),
        ).rejects.toThrow();
      }
      await expect(
        provider.serviceRequest?.(HANDLE, "other.service", body, opts),
      ).rejects.toThrow();
      expect(dial.sent).toHaveLength(initiator === "person" ? 3 : 2);
    },
  );
  it("passes the device service conformance", async () => {
    const { provider } = setup();
    await runDeviceServiceConformance({
      provider,
      handle: HANDLE,
      rules,
      dispose: async () => {},
    });
  });
});
