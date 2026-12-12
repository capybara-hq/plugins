import {
  DEVICE_SERVICE_FILES_DIGEST_VECTOR,
  DeviceAccessError,
  DeviceOfflineError,
  type DeviceStream,
  deviceServiceFilesDigest,
  isSandboxGoneError,
  signedApprovalRefusalMessage,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_SERVICE_ARGV_PROBE, runDeviceServiceConformance } from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import {
  type Connection,
  createDeviceLocalProvider,
  HOST_SERVICE_ENSURE_DEADLINE_MS,
  type LocalDeviceHandle,
  SERVICE_OP_DEADLINE_MS,
} from "../src/index.js";
import {
  APPROVAL,
  consentOf,
  fakeDialIn,
  fakeLog,
  LIMITS,
  memoryStore,
  ROOTS,
  rejection,
  SUPPORT,
  signal,
} from "./fakes.js";

const DEVICE = "dev-1";
const HANDLE: LocalDeviceHandle = { id: DEVICE, roots: ROOTS, limits: LIMITS, generation: "1" };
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
function serviceMachine(opts: { oldMachine?: boolean; preIds?: boolean; codeDir?: unknown } = {}) {
  const digests = new Set<string>();
  const running = new Map<
    string,
    { startedAt: string; network: unknown; entry: string; digest?: string | undefined }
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
        // a capybara-device from before service ids refuses one by its old name rule
        if (opts.preIds)
          return {
            ok: false,
            error: {
              kind: "invalid",
              message: `Invalid device service name "${spec.name}": 1 to 32 characters, a lower-case letter then letters, digits and -`,
            },
          };
        if (opts.oldMachine && !spec.files)
          return { ok: false, error: { kind: "invalid", message: "spec.files must be an object" } };
        const digest = body.filesDigest as string | undefined;
        if (!opts.oldMachine && !running.has(spec.name) && body.ifRunning !== true) {
          if (spec.files) {
            if (digest) digests.add(digest);
          } else if (!digest || !digests.has(digest))
            return { ok: false, error: { kind: "files_needed", message: "send the files" } };
        }
        if (!running.has(spec.name) && body.ifRunning !== true)
          running.set(spec.name, {
            startedAt: new Date().toISOString(),
            network: body.network,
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
  instanceId: DEVICE,
  generation: HANDLE.generation,
  bindingId: "b-1",
  previousGeneration: null,
  status: "awaiting-device" as const,
};

function setup(
  opts: { oldMachine?: boolean; preIds?: boolean; codeDir?: unknown; bound?: boolean } = {},
) {
  const m = serviceMachine(opts);
  const dial = fakeDialIn((req) => m.answer(req.body as Body));
  const { store, connections, rows } = memoryStore();
  if (opts.bound !== false) rows.set(DEVICE, structuredClone(BINDING));
  const provider = createDeviceLocalProvider({ dialIn: dial.channel, log: fakeLog().log }, store);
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
    permissionSupport: { ...SUPPORT, outsideSandbox: true },
    consent: consentOf({ hostServices: "on" }),
    instanceGeneration: HANDLE.generation,
    runtimeIdentity: null,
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
  it("relays 32 approvals unchanged on both ensure attempts and the service request", async () => {
    const { provider, m, connections } = setup();
    helloWith(connections, ["hostServices"]);
    const approvals = Array.from({ length: 32 }, (_, i) => ({ ...APPROVAL, keyId: `key-${i}` }));
    await provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal(), { approvals });
    await provider.serviceRequest?.(HANDLE, SPEC.name, new Uint8Array(), {
      timeoutMs: 1000,
      signal: signal(),
      approvals,
    });
    expect(m.requests.map((r) => r.approvals)).toEqual([approvals, approvals, approvals]);
  });

  it("rejects malformed service approvals before sending", async () => {
    const { provider, m } = setup();
    const approvals = [{ ...APPROVAL, extra: true }];
    await expect(provider.ensureService?.(HANDLE, SPEC, signal(), { approvals })).rejects.toThrow(
      TypeError,
    );
    expect(m.requests).toEqual([]);
  });

  it("preserves the signature refusal on a denied host start without a files retry", async () => {
    const { provider, dial, connections } = setup();
    helloWith(connections, ["hostServices"]);
    const message = signedApprovalRefusalMessage(
      { reason: "missing", kind: "host-service" },
      "sign first",
    );
    dial.state.answer = () => ({ ok: false, error: { kind: "denied", message } });
    await expect(
      provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal()),
    ).rejects.toMatchObject({ name: "SandboxScopeDeniedError", message });
    expect(dial.sent).toHaveLength(1);
  });

  it("refuses more than 32 approvals before either service call", async () => {
    const { provider, m } = setup();
    const approvals = Array(33).fill(APPROVAL);
    await expect(provider.ensureService?.(HANDLE, SPEC, signal(), { approvals })).rejects.toThrow(
      /32/,
    );
    await expect(
      provider.serviceRequest?.(HANDLE, SPEC.name, new Uint8Array(), {
        timeoutMs: 1000,
        signal: signal(),
        approvals,
      }),
    ).rejects.toThrow(/32/);
    expect(m.requests).toEqual([]);
  });
  it("a machine from before service ids answers an actionable update, not a retry", async () => {
    const { m, provider } = setup({ preIds: true });
    await expect(provider.ensureService?.(HANDLE, SPEC, signal())).rejects.toMatchObject({
      name: "SandboxPermissionUnsupportedError",
      message: expect.stringMatching(/update capybara-device on that machine/),
    });
    // refused once, never retried with the files
    expect(m.requests).toHaveLength(1);
  });

  it("ensureService sends service.ensure with base64 files and the device network", async () => {
    const { m, provider } = setup();
    const status = await provider.ensureService?.(HANDLE, SPEC, signal());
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
      network: { kind: "allowlist", hosts: ["example.com"] },
    });
  });

  it("a digest hit starts without sending files", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, signal());
    await provider.stopService?.(HANDLE, "tx.echo", signal());
    m.requests.length = 0;
    const status = await provider.ensureService?.(HANDLE, SPEC, signal());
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
    await provider.ensureService?.(HANDLE, { ...SPEC, files }, signal());
    expect(m.requests[0]).toMatchObject({ filesDigest: DEVICE_SERVICE_FILES_DIGEST_VECTOR.digest });
  });

  it("an old machine's invalid answer to the files-less ensure is retried once with files", async () => {
    const { m, provider } = setup({ oldMachine: true });
    const status = await provider.ensureService?.(HANDLE, SPEC, signal());
    expect(status?.state).toBe("running");
    expect(m.requests).toHaveLength(2);
    expect(m.requests[1]).toHaveProperty("spec.files");
  });

  it("ensureService with ifRunning sends only the name and starts nothing", async () => {
    const { m, provider } = setup();
    const status = await provider.ensureService?.(HANDLE, SPEC, signal(), { ifRunning: true });
    expect(status?.state).toBe("stopped");
    expect(m.requests).toEqual([
      {
        op: "service.ensure",
        spec: { name: "tx.echo" },
        network: { kind: "allowlist", hosts: ["example.com"] },
        ifRunning: true,
      },
    ]);
  });

  it("an ifRunning ensure is never retried with files", async () => {
    const { dial, provider } = setup();
    for (const kind of ["files_needed", "invalid"]) {
      dial.sent.length = 0;
      dial.state.answer = () => ({ ok: false, error: { kind, message: "no" } });
      const e = await rejection(
        provider.ensureService?.(HANDLE, SPEC, signal(), { ifRunning: true }) as Promise<unknown>,
      );
      expect(e).toBeInstanceOf(Error);
      expect(dial.sent).toHaveLength(1);
    }
  });

  it("keeps the machine's code directory and the running files' digest in the status", async () => {
    const codeDir = "/home/me/.capybara/devices/dev-1/services/echo/code";
    const { provider } = setup({ codeDir });
    const status = await provider.ensureService?.(HANDLE, SPEC, signal());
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
      await provider.ensureService?.(HANDLE, { ...SPEC, files: {} }, signal(), { ifRunning: true }),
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

  it("counts signed approvals against the file retry frame capacity", async () => {
    const { m, dial, provider } = setup();
    dial.state.capacity = 128 * 1024;
    const spec = { ...SPEC, files: { "echo.mjs": new Uint8Array(48 * 1024 - 128) } };
    const approvals = [APPROVAL, APPROVAL];
    await expect(provider.ensureService?.(HANDLE, spec, signal(), { approvals })).rejects.toThrow(
      /frame/,
    );
    expect(m.requests).toHaveLength(1);
  });

  it("refuses service files larger than the connection's frame capacity before sending", async () => {
    const { m, dial, provider } = setup();
    dial.state.capacity = 128 * 1024;
    const big = { ...SPEC, files: { "echo.mjs": new Uint8Array(200 * 1024) } };
    const e = await rejection(provider.ensureService?.(HANDLE, big, signal()) as Promise<unknown>);
    expect((e as Error).message).toMatch(/frame/i);
    expect((e as Error).message).toMatch(/MAX_FRAME_BYTES/);
    // Only the digest-first ensure went out; the files never did.
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0]).not.toHaveProperty("spec.files");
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
      await expect(provider.ensureService?.(HANDLE, SPEC, signal())).rejects.toThrow(/invalid/);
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

  it("serviceRequest decodes the reply body", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, signal());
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

  it("serviceStatus and stopService send their ops", async () => {
    const { m, provider } = setup();
    await provider.ensureService?.(HANDLE, SPEC, signal());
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
    expect(dial.streams).toEqual([{ deviceId: DEVICE, body: { service: "tx.echo" }, signal: s }]);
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
      provider.ensureService?.(HANDLE, SPEC, signal()) as Promise<unknown>,
    );
    expect(e1).toBeInstanceOf(DeviceOfflineError);
    const e2 = await rejection(
      provider.openStream?.(HANDLE, { service: "tx.echo" }, signal()) as Promise<unknown>,
    );
    expect(e2).toBeInstanceOf(DeviceOfflineError);
  });

  it("maps typed machine failures to actionable errors", async () => {
    const { dial, provider } = setup();
    dial.state.answer = () => ({
      ok: false,
      error: { kind: "unsupported", message: "no services" },
    });
    const e = await rejection(
      provider.serviceStatus?.(HANDLE, "tx.echo", signal()) as Promise<unknown>,
    );
    expect((e as Error).message).toContain("no services");
    expect((e as Error).name).toMatch(/Unsupported/);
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

  it("after update, an ensure sends the stored network, so the machine restarts a running service", async () => {
    const { m, provider, store } = setup({ bound: false });
    // the handle's generation, committed by its create with the create's limits and fence token
    await store.commitBinding(
      {
        deviceId: DEVICE,
        instanceId: DEVICE,
        generation: HANDLE.generation,
        bindingId: "b-1",
        previousGeneration: null,
        status: "awaiting-device",
        limits: LIMITS,
        fenceToken: 1,
      },
      null,
    );
    await provider.ensureService?.(HANDLE, SPEC, signal());
    const wider = { kind: "allowlist" as const, hosts: ["example.com", "example.org"] };
    expect(
      await provider.update?.(HANDLE, { ...LIMITS, network: wider }, signal(), { token: 2 }),
    ).toBe("updated");
    m.requests.length = 0;
    // the kernel's refresh right after the panel's allow: an ifRunning ensure on the same handle
    await provider.ensureService?.(HANDLE, SPEC, signal(), { ifRunning: true });
    expect(m.requests).toEqual([
      { op: "service.ensure", spec: { name: "tx.echo" }, network: wider, ifRunning: true },
    ]);
    // a stale holder's update changes nothing the next ensure sends
    await expect(provider.update?.(HANDLE, LIMITS, signal(), { token: 1 })).rejects.toMatchObject({
      staleFence: true,
    });
    m.requests.length = 0;
    await provider.ensureService?.(HANDLE, SPEC, signal());
    expect(m.requests[0]).toMatchObject({ network: wider });
  });

  it("never sends loopback ports: a device with an owner reaches localhost without grants", async () => {
    const { m, provider, connections } = setup();
    helloWith(connections, ["networkReport", "projects", "hostServices"]);
    await provider.ensureService?.(HANDLE, SPEC, signal(), { loopbackPorts: [5173] });
    await provider.ensureService?.(HANDLE, SPEC, signal(), {
      ifRunning: true,
      loopbackPorts: [5173],
    });
    expect(m.requests.length).toBeGreaterThan(1);
    for (const r of m.requests) {
      expect(r.network).toEqual({ kind: "allowlist", hosts: ["example.com"] });
      expect(r).not.toHaveProperty("projectReach");
    }
  });

  it("a service call of an older generation is gone before anything is sent", async () => {
    const { m, provider, store } = setup({ bound: false });
    await store.commitBinding(
      {
        deviceId: DEVICE,
        instanceId: DEVICE,
        generation: HANDLE.generation,
        bindingId: "b-1",
        previousGeneration: null,
        status: "awaiting-device",
      },
      null,
    );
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
    const status = await provider.ensureService?.(HANDLE, host, signal());
    expect(status?.state).toBe("running");
    const sent = {
      op: "service.ensure",
      spec: { name: "tx.echo", entry: "echo.mjs", args: ["--x"] },
      filesDigest: deviceServiceFilesDigest(SPEC.files),
      network: { kind: "allowlist", hosts: ["example.com"] },
      host: true,
    };
    expect(m.requests).toEqual([
      sent,
      { ...sent, spec: { ...sent.spec, files: { "echo.mjs": "AQID" } } },
    ]);
  });

  it("a host start waits long enough for the owner's dialog; every other service op keeps the short deadline", async () => {
    expect(HOST_SERVICE_ENSURE_DEADLINE_MS).toBeGreaterThanOrEqual(100_000);
    const { dial, provider, connections } = setup();
    helloWith(connections, ["networkReport", "projects", "hostServices"]);
    const deadlines = () =>
      dial.sent.map((r) => [(r.body as Body).op, (r.body as Body).host === true, r.timeoutMs]);
    await provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal());
    // both the digest-first send and the retry with files are host starts
    expect(deadlines()).toEqual([
      ["service.ensure", true, HOST_SERVICE_ENSURE_DEADLINE_MS],
      ["service.ensure", true, HOST_SERVICE_ENSURE_DEADLINE_MS],
    ]);
    dial.sent.length = 0;
    await provider.ensureService?.(HANDLE, { ...SPEC, name: "tx.other" }, signal());
    await provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal(), { ifRunning: true });
    await provider.serviceStatus?.(HANDLE, SPEC.name, signal());
    await provider.stopService?.(HANDLE, SPEC.name, signal());
    expect(dial.sent.length).toBeGreaterThan(3);
    for (const [op, host, timeoutMs] of deadlines()) {
      expect(host, String(op)).toBe(false);
      expect(timeoutMs, String(op)).toBeLessThanOrEqual(SERVICE_OP_DEADLINE_MS);
    }
    expect(
      deadlines()
        .filter(([op]) => op === "service.ensure")
        .map(([, , t]) => t),
    ).toEqual(
      deadlines()
        .filter(([op]) => op === "service.ensure")
        .map(() => SERVICE_OP_DEADLINE_MS),
    );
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
    const status = await provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal());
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
        provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal()) as Promise<unknown>,
      );
      // the kernel's code for a device that cannot run host services, passed on as is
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
    const status = await provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal(), {
      ifRunning: true,
    });
    expect(status?.state).toBe("stopped");
    expect(m.requests).toEqual([
      {
        op: "service.ensure",
        spec: { name: "tx.echo" },
        network: { kind: "allowlist", hosts: ["example.com"] },
        ifRunning: true,
      },
    ]);
  });

  /** The refusal of a host start the machine answers `consent_needed` with `extra`. */
  const consentRefusal = async (extra: Record<string, unknown>) => {
    const { dial, provider, connections } = setup();
    helloWith(connections, ["hostServices"]);
    dial.state.answer = () => ({
      ok: false,
      error: {
        kind: "consent_needed",
        message: "the owner has not allowed these files",
        key: "tx.echo",
        digest: deviceServiceFilesDigest(SPEC.files),
        ...extra,
      },
    });
    const e = await rejection(
      provider.ensureService?.(HANDLE, { ...SPEC, host: true }, signal()) as Promise<unknown>,
    );
    // refused, never retried with the files
    expect(dial.sent).toHaveLength(1);
    return e as DeviceAccessError;
  };

  it("consent_needed with prompt maps to host_consent_missing naming prompts allow", async () => {
    const e = await consentRefusal({ reason: "timeout", prompt: "0a1b2c3d" });
    expect(e).toBeInstanceOf(DeviceAccessError);
    expect(e).toMatchObject({ name: "DeviceAccessError", code: "host_consent_missing" });
    // the SDK's own `details` (constructor opts), the only part of the refusal the kernel reads
    // (duck-typed, a provider may carry another SDK copy) to word the model's text
    expect(e.details).toEqual({ reason: "timeout", prompt: "0a1b2c3d" });
    expect(Object.hasOwn(e, "details")).toBe(true);
    expect(e).not.toHaveProperty("reason");
    expect(e.message).toContain("capybara-device prompts allow 0a1b2c3d");
    expect(e.message).toContain("tx.echo");
  });

  it("consent_needed with reason never names services enable", async () => {
    const e = await consentRefusal({ reason: "never" });
    expect(e).toMatchObject({ code: "host_consent_missing", details: { reason: "never" } });
    expect(e.message).toContain("capybara-device services enable");
    expect(e.message).not.toContain("prompts allow");
  });

  it("consent_needed with reason full names services revoke", async () => {
    const e = await consentRefusal({ reason: "full" });
    expect(e).toMatchObject({ code: "host_consent_missing", details: { reason: "full" } });
    expect(e.message).toContain("capybara-device services revoke");
  });

  it("each known reason passes through unchanged in details", async () => {
    const reasons = [
      "never",
      "not-now",
      "timeout",
      "declined",
      "changed",
      "revoked",
      "full",
      "rate_limited",
      "pending",
    ];
    const texts = new Set<string>();
    for (const reason of reasons) {
      const e = await consentRefusal({ reason });
      expect(e).toBeInstanceOf(DeviceAccessError);
      expect(e.details).toEqual({ reason });
      expect(e.message).not.toContain("services allow");
      texts.add(e.message);
    }
    expect(texts.size).toBe(reasons.length);
  });

  it("consent_needed with reason rate_limited keeps it in details", async () => {
    const e = await consentRefusal({ reason: "rate_limited" });
    expect(e).toBeInstanceOf(DeviceAccessError);
    expect(e.details).toEqual({ reason: "rate_limited" });
    expect(e.message).toContain("retry in a few minutes");
  });

  it("consent_needed with reason pending names the open question", async () => {
    const e = await consentRefusal({ reason: "pending", prompt: "0a1b2c3d" });
    expect(e.details).toEqual({ reason: "pending", prompt: "0a1b2c3d" });
    expect(e).toBeInstanceOf(DeviceAccessError);
    expect(e).toMatchObject({
      code: "host_consent_missing",
      details: { reason: "pending" },
      message:
        "A question about this is open on the computer right now; the owner can answer it there.",
    });
  });

  it.each(["some-future-reason", "constructor"])(
    "relays an unrecognized reason (%s) with generic approval guidance",
    async (reason) => {
      const e = await consentRefusal({ reason, prompt: "0a1b2c3d" });
      expect(e).toBeInstanceOf(DeviceAccessError);
      expect(e).toMatchObject({
        code: "host_consent_missing",
        details: { reason, prompt: "0a1b2c3d" },
        message: "Ask the owner to check the approval prompts on this computer, then try again.",
      });
    },
  );

  it("consent_needed with a missing or malformed field is an invalid answer", async () => {
    for (const extra of [
      {},
      { reason: "" },
      { reason: 7 },
      { reason: "timeout", prompt: 12 },
      { reason: "timeout", prompt: "x; rm -rf ~" },
      // only the machine's own form: eight lowercase hex characters
      { reason: "timeout", prompt: "abc_DEF" },
      { reason: "timeout", prompt: "0A1B2C3D" },
    ]) {
      const e = await consentRefusal(extra);
      expect(e, JSON.stringify(extra)).not.toBeInstanceOf(DeviceAccessError);
      expect((e as Error).message).toMatch(/invalid answer to service\.ensure/);
      expect((e as Error).message).not.toContain("rm -rf");
    }
  });

  it("with no binding, every service call but a stop is gone before anything is sent", async () => {
    const { m, provider } = setup({ bound: false });
    const gone = async (p: Promise<unknown> | undefined) => {
      const e = await rejection(p as Promise<unknown>);
      expect(isSandboxGoneError(e)).toBe(true);
    };
    await gone(provider.ensureService?.(HANDLE, SPEC, signal()));
    await gone(provider.ensureService?.(HANDLE, SPEC, signal(), { ifRunning: true }));
    await gone(provider.serviceStatus?.(HANDLE, SPEC.name, signal()));
    await gone(
      provider.serviceRequest?.(HANDLE, SPEC.name, new Uint8Array(), {
        signal: signal(),
        timeoutMs: 100,
      }),
    );
    await gone(provider.openStream?.(HANDLE, { service: SPEC.name }, signal()));
    expect(m.requests).toEqual([]);
    await provider.stopService?.(HANDLE, SPEC.name, signal());
    expect(m.requests).toEqual([{ op: "service.stop", name: SPEC.name }]);
  });

  it("passes the device service conformance", async () => {
    const { provider } = setup();
    await runDeviceServiceConformance({
      provider,
      handle: HANDLE,
      dispose: async () => {},
    });
  });
});
