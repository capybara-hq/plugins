import { randomUUID } from "node:crypto";
import {
  assertDeviceServiceFrame,
  assertDeviceServiceUploadAck,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  type DeviceProvider,
  DeviceRequestNotSentError,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  type ExtensionContext,
  parseHostServiceStop,
  parseServiceAdmission,
  parseServiceNetworkAck,
  parseServiceNetworkRoute,
  parseServiceNetworkSnapshot,
  parseServicePlacement,
  planDeviceServiceUpload,
  SandboxGoneError,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { parseDeviceServiceRules } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  EXEC_DEADLINE_MARGIN_MS,
  OP_DEADLINE_MS,
  parseServiceAck,
  SERVICE_OP_DEADLINE_MS,
  ServiceOpRefusedError,
  serviceCall,
} from "./frames.js";
import type { Connection } from "./store.js";

export interface AdmittedDevice extends SandboxHandle {
  generation: string;
  connection: Connection;
}

export interface ServiceMethodDeps {
  getDialIn: () => ExtensionContext["dialIn"];
  now: () => number;
  checkAdmission: (h: SandboxHandle) => Promise<AdmittedDevice>;
  frameCapacity: (deviceId: string) => Promise<number>;
}

const b64Of = (data: Uint8Array): string => Buffer.from(data).toString("base64");

/** An absolute path the machine reported: a string starting with `/`, without NUL. */
const isAbsolutePath = (v: unknown): v is string =>
  typeof v === "string" && v.startsWith("/") && !v.includes("\0");

function validStartTime(
  state: DeviceServiceStatus["state"],
  value: unknown,
): value is string | null {
  if (state === "stopped") return value === null;
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

/** A status must describe the service the kernel asked about. */
function statusOf(v: unknown, name: string): DeviceServiceStatus {
  const s = v as Partial<DeviceServiceStatus> | null;
  if (
    typeof s !== "object" ||
    s === null ||
    Array.isArray(s) ||
    Object.keys(s).some(
      (key) => !["name", "state", "startedAt", "stateDir", "codeDir", "filesDigest"].includes(key),
    ) ||
    s.name !== name ||
    (s.state !== "running" && s.state !== "stopped") ||
    !validStartTime(s.state, s.startedAt) ||
    !isAbsolutePath(s.stateDir) ||
    ("codeDir" in s && !isAbsolutePath(s.codeDir)) ||
    ("filesDigest" in s &&
      (s.state !== "running" ||
        typeof s.filesDigest !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(s.filesDigest)))
  )
    throw new TypeError("invalid service status");
  return {
    name,
    state: s.state,
    startedAt: s.startedAt,
    stateDir: s.stateDir,
    ...(s.codeDir !== undefined && { codeDir: s.codeDir }),
    ...(s.filesDigest !== undefined && { filesDigest: s.filesDigest }),
  };
}

function serviceReply(result: unknown): Uint8Array {
  const r = result as { body?: unknown } | null;
  if (
    typeof r !== "object" ||
    r === null ||
    Array.isArray(r) ||
    Object.keys(r).length !== 1 ||
    typeof r.body !== "string" ||
    r.body.length > 4 * Math.ceil(DEVICE_SERVICE_MAX_MESSAGE / 3)
  )
    throw new TypeError("expected a base64 service body");
  // Node's decoder silently skips invalid characters and accepts non-canonical padding.
  const bytes = Buffer.from(r.body, "base64");
  if (bytes.length > DEVICE_SERVICE_MAX_MESSAGE || bytes.toString("base64") !== r.body)
    throw new TypeError("invalid base64 service body");
  return new Uint8Array(bytes);
}

function sameServiceHolder(before: Connection, after: Connection): boolean {
  return (
    after.orgId === before.orgId &&
    after.machineId === before.machineId &&
    after.connectionId === before.connectionId &&
    after.consent.epoch === before.consent.epoch
  );
}

function makeServiceDispatcher(
  deps: ServiceMethodDeps,
  l: AdmittedDevice,
  capacity: number,
  deadline: number,
  signal: AbortSignal,
) {
  return async <T>(
    body: Parameters<typeof serviceCall>[2],
    parse: (result: unknown) => T,
  ): Promise<T> => {
    signal.throwIfAborted();
    const { connection } = await deps.checkAdmission(l);
    if (!sameServiceHolder(l.connection, connection)) {
      throw new DeviceRequestNotSentError("The machine connection changed during service staging");
    }
    const deadlineMs = Math.min(SERVICE_OP_DEADLINE_MS, Math.ceil(deadline - deps.now()));
    if (deadlineMs <= 0) {
      throw new ToolError("The service start deadline expired. Check the device connection.");
    }
    assertDeviceServiceFrame(body, capacity, deadlineMs);
    return await serviceCall(
      deps.getDialIn(),
      l.id,
      body,
      {
        expectedConnectionId: l.connection.connectionId,
        deadlineMs,
        signal,
      },
      parse,
    );
  };
}

async function ensureServiceImpl(
  deps: ServiceMethodDeps,
  ...[h, spec, o, signal]: Parameters<NonNullable<DeviceProvider["ensureService"]>>
): Promise<DeviceServiceStatus> {
  signal.throwIfAborted();
  const l = await deps.checkAdmission(h);
  const rules = parseDeviceServiceRules(o.rules);
  if (rules.privateHosts.length) {
    throw new TypeError("A service baseline cannot include private host grants");
  }
  const placement = parseServicePlacement(o.placement, {
    host: spec.host,
    ifRunning: o.ifRunning,
  });
  const host = spec.host === true && !o?.ifRunning;
  if (host && !l.connection.features.includes("hostServices")) {
    // the kernel's own code for a device that cannot run host services: it passes the
    // refusal on as is and drops the placement it wrote for this start
    throw new DeviceAccessError(
      "capability_missing",
      "This machine's capybara-device does not offer host services (they need macOS or Linux); update capybara-device on that machine, then retry",
    );
  }
  // A cache miss, every chunk and the final launch share one deadline and enrollment.
  const deadline = deps.now() + SERVICE_OP_DEADLINE_MS;
  const capacity = await deps.frameCapacity(l.id);
  const dispatch = makeServiceDispatcher(deps, l, capacity, deadline, signal);
  const status = (result: unknown) => statusOf(result, spec.name);
  if (o?.ifRunning) {
    return await dispatch(
      { op: "service.ensure", spec: { name: spec.name }, rules, ifRunning: true },
      status,
    );
  }
  const total = Object.values(spec.files).reduce((sum, file) => sum + file.byteLength, 0);
  if (total > DEVICE_SERVICE_FILES_MAX_BYTES) {
    throw new ToolError(
      `Service files total ${total} bytes. Use smaller files to reduce the combined size to ${DEVICE_SERVICE_FILES_MAX_BYTES} bytes or less.`,
    );
  }
  const probe = {
    op: "service.ensure" as const,
    rules,
    spec: {
      name: spec.name,
      entry: spec.entry,
      args: spec.args,
      ...(spec.env && !host && { env: spec.env }),
    },
    filesDigest: deviceServiceFilesDigest(spec.files),
    ...(host && { host: true as const }),
    ...(placement && { placement }),
  };
  try {
    return await dispatch(probe, status);
  } catch (e) {
    if (!(e instanceof ServiceOpRefusedError) || e.refusal !== "files_needed") throw e;
  }
  signal.throwIfAborted();
  const plan = planDeviceServiceUpload(
    probe,
    spec.files,
    randomUUID(),
    capacity,
    SERVICE_OP_DEADLINE_MS,
  );
  if (plan.inline) {
    return await dispatch({ ...probe, spec: { ...probe.spec, files: plan.inline } }, status);
  }
  for (const chunk of plan.chunks) {
    await dispatch(chunk, (result) => assertDeviceServiceUploadAck(chunk, result));
  }
  return await dispatch({ ...probe, upload: plan.upload }, status);
}

async function stopHostServiceImpl(
  deps: ServiceMethodDeps,
  ...[h, input, signal]: Parameters<NonNullable<DeviceProvider["stopHostService"]>>
) {
  signal.throwIfAborted();
  const stop = parseHostServiceStop(input);
  const local = await deps.checkAdmission(h);
  const { machineId, connectionId } = local.connection;
  if (!connectionId || machineId !== stop.machineId) {
    throw new DeviceRequestNotSentError("The original host service enrollment is unavailable");
  }
  const receipt = await serviceCall(
    deps.getDialIn(),
    local.id,
    { op: "service.stopHost", ...stop },
    { expectedConnectionId: connectionId, deadlineMs: SERVICE_OP_DEADLINE_MS, signal },
    (result) => parseHostServiceStop(result, stop),
  );
  const current = await deps.checkAdmission(local);
  if (
    current.connection.machineId !== machineId ||
    current.connection.connectionId !== connectionId
  ) {
    throw new SandboxOperationOutcomeUnknownError(
      "The host service connection changed during stop",
    );
  }
  signal.throwIfAborted();
  return receipt;
}

async function syncServiceNetworkImpl(
  deps: ServiceMethodDeps,
  ...[h, input, signal]: Parameters<NonNullable<DeviceProvider["syncServiceNetwork"]>>
) {
  signal.throwIfAborted();
  const snapshot = parseServiceNetworkSnapshot(input);
  const l = await deps.checkAdmission(h);
  if (l.connection.consent.epoch !== snapshot.epoch) {
    throw new SandboxGoneError("Service network enrollment changed");
  }
  const id = l.connection.connectionId;
  // The kernel budgets preparation and dispatch and the device enforces the lease.
  // Preserve the absolute expiry across clocks and pass through the kernel's cancellation.
  const ack = await serviceCall(
    deps.getDialIn(),
    l.id,
    { op: "service.network", ...snapshot },
    { expectedConnectionId: id, deadlineMs: SERVICE_OP_DEADLINE_MS, signal },
    (result) => parseServiceNetworkAck(result, snapshot),
  );
  const current = await deps.checkAdmission(l);
  if (
    current.connection.consent.epoch !== snapshot.epoch ||
    current.connection.connectionId !== id
  ) {
    throw new SandboxGoneError("Stale service network receipt");
  }
  signal.throwIfAborted();
  return ack;
}

async function serviceRequestImpl(
  deps: ServiceMethodDeps,
  ...[h, name, body, o]: Parameters<NonNullable<DeviceProvider["serviceRequest"]>>
): Promise<Uint8Array> {
  const route = o.route === undefined ? undefined : parseServiceNetworkRoute(o.route);
  if (route && o.admission !== undefined) {
    throw new TypeError("Cannot mix network routing with host admission");
  }
  const l = await deps.checkAdmission(h);
  const admission = o.admission === undefined ? undefined : parseServiceAdmission(o.admission);
  if (
    admission &&
    (admission.service !== name ||
      admission.deviceId !== h.id ||
      l.connection.orgId !== admission.orgId)
  ) {
    throw new TypeError("Service admission does not match the device, organization or service");
  }
  return await serviceCall(
    deps.getDialIn(),
    l.id,
    {
      op: "service.request",
      name,
      body: b64Of(body),
      timeoutMs: o.timeoutMs,
      ...(route && { route }),
      ...(admission && { admission }),
    },
    {
      expectedConnectionId: l.connection.connectionId,
      deadlineMs: o.timeoutMs + EXEC_DEADLINE_MARGIN_MS,
      signal: o.signal,
    },
    serviceReply,
  );
}

export function createServiceMethods(
  deps: ServiceMethodDeps,
): Pick<
  DeviceProvider,
  | "ensureService"
  | "stopHostService"
  | "stopService"
  | "serviceStatus"
  | "syncServiceNetwork"
  | "serviceRequest"
  | "openStream"
> {
  return {
    ensureService: (h, spec, o, signal) => ensureServiceImpl(deps, h, spec, o, signal),
    stopHostService: (h, input, signal) => stopHostServiceImpl(deps, h, input, signal),
    async stopService(h, name, signal) {
      const l = await deps.checkAdmission(h);
      await serviceCall(
        deps.getDialIn(),
        l.id,
        { op: "service.stop", name },
        {
          expectedConnectionId: l.connection.connectionId,
          deadlineMs: SERVICE_OP_DEADLINE_MS,
          signal,
        },
        parseServiceAck,
      );
    },
    async serviceStatus(h, name, signal) {
      const l = await deps.checkAdmission(h);
      return await serviceCall(
        deps.getDialIn(),
        l.id,
        { op: "service.status", name },
        { expectedConnectionId: l.connection.connectionId, deadlineMs: OP_DEADLINE_MS, signal },
        (result) => statusOf(result, name),
      );
    },
    syncServiceNetwork: (h, input, signal) => syncServiceNetworkImpl(deps, h, input, signal),
    serviceRequest: (h, name, body, o) => serviceRequestImpl(deps, h, name, body, o),
    async openStream(h, target, signal) {
      const l = await deps.checkAdmission(h);
      return await deps
        .getDialIn()
        .openStream(
          l.id,
          { service: target.service },
          { expectedConnectionId: l.connection.connectionId, signal },
        );
    },
  };
}
