import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  DeviceAccessError,
  type DeviceProvider,
  type DeviceReport,
  type DeviceServiceStatus,
  defineExtension,
  deviceServiceFilesDigest,
  parseHostServiceStop,
  parseMachineConsent,
  parseRefreshAck,
  parseTreeStop,
  SandboxGoneError,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  parseDeviceFrame,
  parseOpResult,
} from "@capybara-hq/plugin-sdk/device-protocol";

/**
 * Test-only `device-provider@2` over the dial-in channel for the local agents kernel test (core's
 * `fake-dial-in` test fixture is not published, and a plugin test loads no other plugin). A
 * machine connecting with {@link PROTOCOL} serves the device: every operation is relayed through
 * `ctx.dialIn.request` as `{ op, args }`, the device service ops as `capybara-device` takes them
 * (`service.ensure`, `service.stop`, `service.status`, `service.request`), so a
 * `FakeDialInMachine` answers them with `fakeHostServiceHandler` from `@capybara-hq/testing`. A
 * `consent_needed` answer is `DeviceAccessError("host_consent_missing")`. The machine's
 * `{ op: "service.event", name, seq, body }` frames go to `ctx.devices.serviceEvent` and are
 * acked (`service.event.ack`) once stored. The hello body is a protocol 9 `DeviceHello` (parsed strictly
 * with `parseDeviceFrame`); its consent revision and escalation claim are kept in `ctx.kv` for
 * the report and the permission support.
 */
const PROTOCOL = DEVICE_DIAL_IN_PROTOCOL;
const NAME_PREFIX = "cap-device-";
const TIMEOUT_MS = 30_000;

interface Hello {
  machineId: string;
  connectionId: string;
  revision: string;
  outsideSandbox: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const deviceIdOfName = (name: string): string =>
  name.startsWith(NAME_PREFIX) ? name.slice(NAME_PREFIX.length) : name;

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");

export default defineExtension({
  name: "fake-dial-in",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "测试夹具：为本地智能体集成测试提供模拟设备。",
        en: "Test fixture: provides a simulated device for the local agents integration test.",
      },
    },
  ],
  permissions: {
    dialIn: {
      protocol: PROTOCOL,
      purpose: {
        zh: "测试夹具：通过模拟设备连接转发设备服务请求。",
        en: "Test fixture: relays device service requests over the simulated device connection.",
      },
    },
    kv: {
      purpose: {
        zh: "测试夹具：缓存模拟设备上报的版本与沙箱支持信息。",
        en: "Test fixture: caches the simulated device's revision and sandbox support.",
      },
    },
  },
  setup(ctx) {
    const readHello = async (deviceId: string): Promise<Hello | null> => {
      const raw = await ctx.kv.get(`hello:${deviceId}`);
      return raw === null ? null : (JSON.parse(raw) as Hello);
    };
    const relay = (deviceId: string, op: string, args: unknown, signal: AbortSignal) =>
      ctx.dialIn.request(deviceId, { op, args }, { timeoutMs: TIMEOUT_MS, signal });
    const relayHandle = (h: SandboxHandle, op: string, signal: AbortSignal, args: unknown = {}) =>
      relay(h.id, op, args, signal);

    const serviceCall = async (
      deviceId: string,
      body: Record<string, unknown>,
      signal: AbortSignal,
      expectedConnectionId?: string,
    ): Promise<unknown> => {
      const answer = await ctx.dialIn.request(deviceId, body, {
        timeoutMs: TIMEOUT_MS,
        signal,
        ...(expectedConnectionId && { expectedConnectionId }),
      });
      if (!isRecord(answer)) throw new Error("the machine sent no service answer");
      if (answer.ok === true) return answer.result;
      const error = isRecord(answer.error) ? answer.error : {};
      const message = typeof error.message === "string" ? error.message : "refused";
      if (error.kind === "consent_needed")
        throw new DeviceAccessError("host_consent_missing", message);
      throw new Error(message);
    };

    const unsupported = async (): Promise<never> => {
      throw new Error("not supported by the fake-dial-in test provider");
    };

    const provider: DeviceProvider = {
      declarations: {
        owner: true,
        outsideSandbox: true,
        hostServices: true,
        privateHosts: false,
        egressAllowlist: false,
      },
      async report(device): Promise<DeviceReport> {
        const hello = await readHello(device.deviceId);
        return {
          revision: hello?.revision ?? "0",
          description: { en: "Fake dial-in device" },
          home: null,
          limits: [],
          reset: false,
        };
      },
      dialIn: {
        async onHello(deviceId, hello, _signal, connection) {
          const body = parseDeviceFrame(hello, "hello");
          await ctx.kv.set(
            `hello:${deviceId}`,
            JSON.stringify({
              machineId: connection.machineId,
              connectionId: connection.connectionId,
              revision: String(body.consent.revision),
              outsideSandbox: body.consent.outsideSandbox,
            } satisfies Hello),
            { ttlSeconds: 3600 },
          );
          await ctx.devices.reportChanged(deviceId);
          return { ok: true };
        },
        async onFrame(deviceId, frame) {
          if (!isRecord(frame) || frame.op !== "service.event") return;
          const name = String(frame.name);
          const seq = Number(frame.seq);
          await ctx.devices.serviceEvent({
            deviceId,
            service: name,
            seq,
            body: new Uint8Array(Buffer.from(String(frame.body), "base64")),
          });
          await ctx.dialIn.request(
            deviceId,
            { op: "service.event.ack", name, seq },
            { timeoutMs: TIMEOUT_MS, signal: ctx.signal },
          );
        },
        async onClose() {},
      },
      async createFileSystem({ name, signal }) {
        const id = deviceIdOfName(name);
        await relay(id, "createFileSystem", { name }, signal);
        return { id };
      },
      async destroyFileSystem(fs, signal) {
        await relay(fs.id, "destroyFileSystem", {}, signal);
      },
      async destroyFileSystemByName(name, signal) {
        await relay(deviceIdOfName(name), "destroyFileSystemByName", { name }, signal);
      },
      async create({ name, signal }) {
        const id = deviceIdOfName(name);
        await relay(id, "create", { name }, signal);
        return { id };
      },
      async resume(h, opts, signal) {
        return (await relayHandle(h, "resume", signal, opts)) === "gone" ? "gone" : "resumed";
      },
      async suspend(h, signal) {
        await relayHandle(h, "suspend", signal);
      },
      async destroy(h, signal) {
        await relayHandle(h, "destroy", signal);
      },
      async destroyByName(name, signal) {
        await relay(deviceIdOfName(name), "destroyByName", { name }, signal);
      },
      async kill(h, args, signal) {
        return parseOpResult("kill", await relayHandle(h, "kill", signal, args));
      },
      async refreshDeadline(h, refresh, signal) {
        return parseRefreshAck(await relayHandle(h, "refreshDeadline", signal, refresh), refresh);
      },
      async stopTree(h, tree, signal) {
        return parseTreeStop(await relayHandle(h, "stopTree", signal, tree), tree);
      },
      async lowerCeiling(device, lower, signal) {
        return parseMachineConsent(await relay(device.deviceId, "lowerCeiling", lower, signal));
      },
      startBackground: unsupported,
      backgroundStatus: unsupported,
      backgroundTail: unsupported,
      exec: unsupported,
      readFile: unsupported,
      writeFile: unsupported,
      stat: unsupported,
      list: unsupported,
      scan: unsupported,
      async ensureService(h, spec, opts, signal) {
        if (opts?.ifRunning === true)
          return (await serviceCall(
            h.id,
            { op: "service.ensure", spec: { name: spec.name }, ifRunning: true },
            signal,
          )) as DeviceServiceStatus;
        const files: Record<string, string> = {};
        for (const [path, data] of Object.entries(spec.files)) files[path] = b64(data);
        return (await serviceCall(
          h.id,
          {
            op: "service.ensure",
            spec: { name: spec.name, entry: spec.entry, args: spec.args, files },
            filesDigest: deviceServiceFilesDigest(spec.files),
            ...(spec.host === true && { host: true }),
            ...(opts.placement && { placement: opts.placement }),
          },
          signal,
        )) as DeviceServiceStatus;
      },
      async stopHostService(h, input, signal) {
        const stop = parseHostServiceStop(input);
        const hello = await readHello(h.id);
        if (!hello || hello.machineId !== stop.machineId)
          throw new SandboxGoneError("Host stop enrollment changed");
        const result = await serviceCall(
          h.id,
          { op: "service.stopHost", ...stop },
          signal,
          hello.connectionId,
        );
        if ((await readHello(h.id))?.connectionId !== hello.connectionId)
          throw new SandboxGoneError("Host stop connection changed");
        return parseHostServiceStop(result, stop);
      },
      async stopService(h, name, signal) {
        await serviceCall(h.id, { op: "service.stop", name }, signal);
      },
      async serviceStatus(h, name, signal) {
        return (await serviceCall(
          h.id,
          { op: "service.status", name },
          signal,
        )) as DeviceServiceStatus;
      },
      async serviceRequest(h, name, body, opts) {
        const result = (await serviceCall(
          h.id,
          {
            op: "service.request",
            name,
            body: b64(body),
            timeoutMs: opts.timeoutMs,
            ...(opts.admission && { admission: opts.admission }),
          },
          opts.signal,
        )) as { body?: unknown } | null;
        if (typeof result?.body !== "string") throw new Error("the machine sent no answer body");
        return new Uint8Array(Buffer.from(result.body, "base64"));
      },
    };
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, provider);
  },
});
