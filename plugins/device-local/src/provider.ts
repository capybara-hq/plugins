import { randomUUID } from "node:crypto";
import {
  assertDeviceServiceFrame,
  assertDeviceServiceUploadAck,
  CLOCK_SKEW_MS,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  type DeviceFence,
  DeviceOfflineError,
  type DeviceProvider,
  DeviceRequestNotSentError,
  type DeviceServiceStatus,
  deviceExecTagTime,
  deviceServiceFilesDigest,
  type ExtensionContext,
  isDeviceOfflineError,
  parseExecRequest,
  parseHostServiceStop,
  parseLowerCeiling,
  parseLowerCeilingAck,
  parseServiceAdmission,
  parseServiceNetworkAck,
  parseServiceNetworkRoute,
  parseServiceNetworkSnapshot,
  parseServicePlacement,
  parseTreeStop,
  planDeviceServiceUpload,
  SandboxGoneError,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
  type SandboxRoots,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import {
  type DeviceOp,
  parseDeviceFrame,
  parseDeviceServiceRules,
} from "@capybara-hq/plugin-sdk/device-protocol";
import {
  activate,
  allocateFileSystem,
  deleteFileSystem,
  reserve,
  reserveDestroy,
  retire,
} from "./bindings.js";
import {
  EXEC_DEADLINE_MARGIN_MS,
  machineCall,
  OP_DEADLINE_MS,
  parseServiceAck,
  SERVICE_OP_DEADLINE_MS,
  ServiceOpRefusedError,
  serviceCall,
} from "./frames.js";
import type { DeviceLocalStore } from "./store.js";

export { EXEC_DEADLINE_MARGIN_MS, OP_DEADLINE_MS } from "./frames.js";

/**
 * Room left in a frame for everything around a read result's base64 data (the response
 * envelope): a read is clamped so the machine's answer fits the connection's frame capacity.
 */
export const FRAME_ENVELOPE_BYTES = 64 * 1024;

/** The most raw bytes whose base64 plus {@link FRAME_ENVELOPE_BYTES} fit in `maxFrameBytes`. */
export const maxReadBytes = (maxFrameBytes: number): number =>
  Math.max(0, Math.floor((maxFrameBytes - FRAME_ENVELOPE_BYTES) / 4) * 3);

/**
 * The negotiated frame capacity of the machine's current connection (`ctx.dialIn.capacity`, the
 * smaller of the machine's and the deployment's `CAPYBARA_DEVICES__DIAL_IN__MAX_FRAME_BYTES`),
 * read before every sized request. No machine holding the device (null), or a capacity that
 * cannot be read, is the device being offline.
 */
export async function frameCapacity(
  dialIn: Pick<ExtensionContext["dialIn"], "capacity">,
  deviceId: string,
): Promise<number> {
  let cap: { maxFrameBytes: number } | null;
  try {
    cap = await dialIn.capacity(deviceId);
  } catch (e) {
    if (isDeviceOfflineError(e)) throw e;
    throw new DeviceOfflineError(deviceId, { cause: e });
  }
  if (cap === null) throw new DeviceOfflineError(deviceId);
  return cap.maxFrameBytes;
}

const NAME_PREFIX = "cap-device-";

export interface LocalDeviceHandle extends SandboxHandle {
  roots: SandboxRoots;

  generation: string;
}

/** The device id of a `cap-device-<deviceId>` name; undefined for any other name. */
export const deviceIdOfName = (name: string): string | undefined =>
  name.startsWith(NAME_PREFIX) && name.length > NAME_PREFIX.length
    ? name.slice(NAME_PREFIX.length)
    : undefined;

/** The handle's local fields, or undefined when it is not one this provider made. */
function localHandle(h: SandboxHandle): LocalDeviceHandle | undefined {
  const l = h as Partial<LocalDeviceHandle>;
  return l.roots && typeof l.generation === "string" ? (h as LocalDeviceHandle) : undefined;
}

const bytesOf = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, "base64"));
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

/** The handle as a local one, or the kernel rebuilds the instance (a handle it cannot use). */
function requireLocal(h: SandboxHandle): LocalDeviceHandle {
  const l = localHandle(h);
  if (!l) throw new SandboxGoneError("The instance handle is not a connected machine's instance");
  return l;
}

export type DeviceLocalLifecycle = Omit<DeviceProvider, "report" | "dialIn">;

export function createDeviceLocalProvider(
  ctx: Pick<ExtensionContext, "dialIn" | "log"> & Partial<Pick<ExtensionContext, "devices">>,
  store: DeviceLocalStore,
  opts: { now?: () => number } = {},
): DeviceLocalLifecycle {
  // Isolated setup registers the provider without access to the kernel's dial-in channel.
  const call = machineCall({ request: (...args) => ctx.dialIn.request(...args) });
  const now = opts.now ?? Date.now;
  const checkAdmission = async (h: SandboxHandle) => {
    const l = { ...requireLocal(h) };
    const { binding: b, connection } = await store.change(l.id, ({ binding, connection }) => ({
      result: { binding, connection },
    }));
    if (b?.status !== "active" || b.generation !== l.generation)
      throw new SandboxGoneError("The device no longer holds this instance generation");
    if (!connection) throw new DeviceOfflineError(l.id);
    return { ...l, connection };
  };
  // A reply from an old socket cannot prove the current holder's outcome.
  const verifyHolder = async (admitted: Awaited<ReturnType<typeof checkAdmission>>) => {
    const { connection: before } = admitted;
    // Once a command was sent, a missing generation must not invite a retry.
    const { connection: after } = await checkAdmission(admitted).catch((cause: unknown) => {
      throw new SandboxOperationOutcomeUnknownError(
        "The machine could not be verified after dispatch",
        { cause },
      );
    });
    if (
      before.orgId !== after.orgId ||
      before.machineId !== after.machineId ||
      before.connectionId !== after.connectionId ||
      before.consent.epoch !== after.consent.epoch
    )
      throw new SandboxOperationOutcomeUnknownError(
        "The machine connection changed during the operation",
      );
  };
  const send = async <Op extends DeviceOp>(
    h: SandboxHandle,
    op: Op,
    args: object,
    signal: AbortSignal,
    deadlineMs = OP_DEADLINE_MS,
  ) => {
    signal.throwIfAborted();
    const l = await checkAdmission(h);
    const result = await call(l.id, op, args, {
      expectedConnectionId: l.connection.connectionId,
      signal,
      deadlineMs,
    });
    if (op === "backgroundStart" || op === "stopTree") await verifyHolder(l);
    return result;
  };
  const checkStart = (tag: string) => {
    const time = deviceExecTagTime(tag);
    if (time === null || time > now() + CLOCK_SKEW_MS)
      throw new TypeError("Expected a lowercase UUIDv7 tag within the clock skew limit");
  };

  const kill: DeviceProvider["kill"] = async (h, { tags }, signal) => {
    signal.throwIfAborted();
    const requested = [...tags];
    parseDeviceFrame({ op: "kill", args: { tags: requested } }, "req");
    // Protocol 8 operation IDs lack the UUIDv7 start fence. Never infer
    // that a legacy command stopped from a new tombstone for its ID.
    if (requested.some((tag) => deviceExecTagTime(tag) === null))
      throw new TypeError("Invalid command tag: expected a lowercase UUIDv7");
    const admitted = await checkAdmission(h);
    const killed: string[] = [],
      stopped: string[] = [];
    // Allow room for both arrays even when every requested command is running.
    const cap = await frameCapacity(ctx.dialIn, h.id);
    const batchSize = Math.floor((cap - 1024) / (2 * 67));
    if (batchSize < 1)
      throw new ToolError(
        "The negotiated frame cannot carry a stop acknowledgement. Ask the administrator to check the device frame limit.",
      );
    for (let i = 0; i < requested.length; i += batchSize) {
      const batch = requested.slice(i, i + batchSize);
      try {
        await verifyHolder(admitted);
      } catch (error) {
        if (i === 0)
          throw new DeviceRequestNotSentError("The machine changed before the first stop batch");
        throw error;
      }
      const result = await call(
        admitted.id,
        "kill",
        { tags: batch },
        {
          signal,
          expectedConnectionId: admitted.connection.connectionId,
          deadlineMs: OP_DEADLINE_MS,
        },
      );
      const expected = new Set(batch);
      for (const list of [result.killed, result.stopped]) {
        if (list.some((tag) => !expected.has(tag)) || new Set(list).size !== list.length)
          throw new ToolError(
            "The machine returned an invalid stop acknowledgement. Check the command status before taking further action.",
          );
      }
      killed.push(...result.killed);
      stopped.push(...result.stopped);
    }
    await verifyHolder(admitted);
    return { killed, stopped };
  };

  // Capture the admitted holder before waiting on the lifecycle lock, then revalidate
  // both identities under it. The channel can still be resolving the same socket when a
  // different replica reserves a replacement, so keep the lock through the reply.
  const transition = async <Op extends "resume" | "suspend">(
    h: SandboxHandle,
    op: Op,
    args: object,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    const l = localHandle(h);
    if (!l) return;
    const admitted = await store.change(h.id, ({ binding, connection }) => {
      if (binding?.generation !== l.generation || binding.status !== "active")
        return { result: undefined };
      if (!connection) throw new DeviceOfflineError(h.id);
      return { result: connection.connectionId };
    });
    if (admitted === undefined) return;
    return store.lifecycle(h.id, async ({ binding, connection }) => {
      if (binding?.generation !== l.generation || binding.status !== "active") return;
      if (connection?.connectionId !== admitted)
        throw new DeviceRequestNotSentError(
          "The machine reconnected before the power request could be sent",
        );
      return call(h.id, op, args, {
        expectedConnectionId: admitted,
        signal,
        deadlineMs: OP_DEADLINE_MS,
      });
    });
  };

  const destroy = async (
    id: string,
    generation: string | undefined,
    signal: AbortSignal,
    fence: DeviceFence | null,
  ) => {
    signal.throwIfAborted();
    const reserved = await reserveDestroy(store, id, generation, fence);
    if (!reserved) return;
    await store.lifecycle(id, async ({ binding, connection }) => {
      if (
        binding?.generation !== reserved.generation ||
        binding.status !== "destroying" ||
        connection?.connectionId !== reserved.connectionId
      )
        throw new SandboxGoneError("Device changed during cleanup");
      await call(
        id,
        "destroy",
        {},
        { expectedConnectionId: reserved.connectionId, signal, deadlineMs: OP_DEADLINE_MS },
      );
    });
    await retire(store, id, reserved.generation, fence);
  };

  return {
    declarations: {
      owner: true,
      outsideSandbox: true,
      privateHosts: true,
      egressAllowlist: false,
      hostServices: true,
    },
    async createFileSystem({ name, signal }) {
      signal.throwIfAborted();
      const id = deviceIdOfName(name);
      if (!id) throw new Error("Invalid device name");
      return allocateFileSystem(store, id);
    },
    async destroyFileSystem(fs, signal) {
      signal.throwIfAborted();
      const id = await store.deviceOfFileSystem(fs.id);
      if (id) await deleteFileSystem(store, id, fs.id);
    },
    async destroyFileSystemByName(name, signal) {
      signal.throwIfAborted();
      const id = deviceIdOfName(name);
      if (id) await deleteFileSystem(store, id);
    },
    async create({ name, fileSystem, limits, rules, fence, signal }): Promise<LocalDeviceHandle> {
      signal.throwIfAborted();
      const id = deviceIdOfName(name);
      if (!id) throw new Error("The instance does not belong to this file system");
      const { args } = parseDeviceFrame({ op: "create", args: { limits, rules } }, "req");
      const { generation, connectionId } = await reserve(store, id, fence, now, fileSystem.id);
      const { roots } = await store.lifecycle(id, ({ binding, connection }) => {
        if (
          binding?.generation !== generation ||
          binding.status !== "pending" ||
          connection?.connectionId !== connectionId
        )
          throw new SandboxGoneError("Device changed during creation");
        return call(id, "create", args, {
          signal,
          deadlineMs: OP_DEADLINE_MS,
          expectedConnectionId: connectionId,
        });
      });
      await activate(store, id, generation, connectionId);
      return { id, roots, generation };
    },
    async resume(h, { rules }, signal) {
      const result = await transition(h, "resume", { rules }, signal);
      if (!result) return "gone";
      await checkAdmission(h);
      return result.state;
    },
    async suspend(h, signal) {
      await transition(h, "suspend", {}, signal);
    },
    async destroy(h, signal, fence) {
      signal.throwIfAborted();
      const l = localHandle(h);
      if (l) await destroy(h.id, l.generation, signal, fence);
    },
    async destroyByName(name, signal, fence) {
      signal.throwIfAborted();
      const id = deviceIdOfName(name);
      if (id) await destroy(id, undefined, signal, fence);
    },
    async exec(h, req, signal) {
      signal.throwIfAborted();
      const { tag, timeoutMs } = req;
      checkStart(tag);
      const { args } = parseDeviceFrame({ op: "exec", args: req }, "req");
      const l = await checkAdmission(h);
      signal.throwIfAborted();
      try {
        const result = await call(l.id, "exec", args, {
          expectedConnectionId: l.connection.connectionId,
          signal,
          deadlineMs: timeoutMs + EXEC_DEADLINE_MARGIN_MS,
        });
        await verifyHolder(l);
        return result;
      } catch (error) {
        if (!signal.aborted) throw error;
        // The channel drops a cancelled response. Confirm that the exact tag is fenced
        // before reporting an interrupted command, even if the original frame was delayed.
        const result = await kill(l, { tags: [tag] }, AbortSignal.timeout(4000));
        if (!result.stopped.includes(tag))
          throw new SandboxOperationOutcomeUnknownError(
            "The machine has not confirmed the aborted command stopped",
          );
        return { stdout: "", stderr: "", exitCode: null, timedOut: false, truncated: false };
      }
    },
    async startBackground(h, req, signal) {
      signal.throwIfAborted();
      const parsed = parseExecRequest(req);
      checkStart(parsed.tag);
      return send(h, "backgroundStart", parsed, signal, parsed.timeoutMs + EXEC_DEADLINE_MARGIN_MS);
    },
    backgroundStatus: (h, args, signal) => send(h, "backgroundStatus", args, signal),
    async backgroundTail(h, args, signal) {
      const tail = await send(h, "backgroundTail", args, signal);
      if (tail.nextByte < args.fromByte || tail.nextByte - args.fromByte > args.maxBytes)
        throw new ToolError(
          "Invalid output cursor from the machine. Retry the read from the last confirmed offset.",
        );
      return tail;
    },
    kill,
    async readFile(h, { path, maxBytes, rules }, signal) {
      signal.throwIfAborted();
      const cap = await frameCapacity(ctx.dialIn, h.id);
      const limit = Math.min(maxBytes, maxReadBytes(cap));
      const r = await send(h, "readFile", { path, maxBytes: limit, rules }, signal);
      if (!r) return null;
      const data = bytesOf(r.dataB64);
      if (data.length > limit || b64Of(data) !== r.dataB64)
        throw new ToolError("Invalid file data from the machine. Retry the file read.");
      return { data, truncated: r.truncated };
    },
    async writeFile(h, { path, bytes, rules }, signal) {
      signal.throwIfAborted();
      const cap = await frameCapacity(ctx.dialIn, h.id);
      if (bytes.byteLength > maxReadBytes(cap))
        throw new ToolError("The file is too large for the connected machine. Use smaller writes.");
      await send(h, "writeFile", { path, dataB64: b64Of(bytes), rules }, signal);
    },
    stat: (h, args, signal) => send(h, "stat", args, signal),
    list: (h, path, { signal, limit }) => send(h, "list", { path, limit }, signal),
    scan: (h, base, { signal }) => send(h, "scan", { base }, signal),
    async stopTree(h, input, signal) {
      const tree = parseTreeStop(input);
      const result = await send(h, "stopTree", tree, signal);
      return parseTreeStop(result, tree);
    },
    async lowerCeiling({ deviceId, orgId }, input, signal) {
      signal.throwIfAborted();
      const lower = parseLowerCeiling(input);
      const c = await store.connectionOf(deviceId, orgId);
      if (!c?.connectionId || c.consent.epoch !== lower.epoch)
        throw new Error("The local consent has changed");
      const { connectionId, machineId, consent } = c;
      const expected = { ...consent, ...lower };
      if (lower.revision === consent.revision) parseLowerCeilingAck(consent, expected);
      const reply = await call(deviceId, "lowerCeiling", lower, {
        expectedConnectionId: connectionId,
        signal,
        deadlineMs: OP_DEADLINE_MS,
      });
      const current = await store.connectionOf(deviceId, orgId);
      if (
        current?.connectionId !== connectionId ||
        current.machineId !== machineId ||
        current.consent.epoch !== lower.epoch
      )
        throw new Error("The connection changed during the reduction");
      signal.throwIfAborted();
      if (lower.revision === consent.revision || lower.revision === consent.revision + 1)
        return parseLowerCeilingAck(reply, expected);
      // A hello may predate multiple reductions or follow a later local change.
      // The wire parser already validated the full report. Only the kernel's
      // persisted expectation can verify an untouched switch across this gap.
      if (
        reply.epoch !== lower.epoch ||
        reply.revision !== lower.revision ||
        (lower.outsideSandbox === false && reply.outsideSandbox) ||
        (lower.hostServices === false && reply.hostServices)
      )
        throw new TypeError("Ceiling acknowledgement does not match the issued reduction");
      return reply;
    },

    async ensureService(h, spec, o, signal) {
      signal.throwIfAborted();
      const l = await checkAdmission(h);
      const rules = parseDeviceServiceRules(o.rules);
      if (rules.privateHosts.length)
        throw new TypeError("A service baseline cannot include private host grants");
      const placement = parseServicePlacement(o.placement, {
        host: spec.host,
        ifRunning: o.ifRunning,
      });
      const features = l.connection.features;
      const host = spec.host === true && !o?.ifRunning;
      if (host && !features.includes("hostServices"))
        // the kernel's own code for a device that cannot run host services: it passes the
        // refusal on as is and drops the placement it wrote for this start
        throw new DeviceAccessError(
          "capability_missing",
          "This machine's capybara-device does not offer host services (they need macOS or Linux); update capybara-device on that machine, then retry",
        );
      // A cache miss, every chunk and the final launch share one deadline and enrollment.
      const deadline = now() + SERVICE_OP_DEADLINE_MS;
      const capacity = await frameCapacity(ctx.dialIn, l.id);
      const dispatch = async <T>(
        body: Parameters<typeof serviceCall>[2],
        parse: (result: unknown) => T,
      ) => {
        signal.throwIfAborted();
        const { connection } = await checkAdmission(l);
        if (
          connection.orgId !== l.connection.orgId ||
          connection.machineId !== l.connection.machineId ||
          connection.connectionId !== l.connection.connectionId ||
          connection.consent.epoch !== l.connection.consent.epoch
        )
          throw new DeviceRequestNotSentError(
            "The machine connection changed during service staging",
          );
        const deadlineMs = Math.min(SERVICE_OP_DEADLINE_MS, Math.ceil(deadline - now()));
        if (deadlineMs <= 0)
          throw new ToolError("The service start deadline expired. Check the device connection.");
        assertDeviceServiceFrame(body, capacity, deadlineMs);
        return await serviceCall(
          ctx.dialIn,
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
      const status = (result: unknown) => statusOf(result, spec.name);
      if (o?.ifRunning)
        return await dispatch(
          {
            op: "service.ensure",
            spec: { name: spec.name },
            rules,
            ifRunning: true,
          },
          status,
        );
      const total = Object.values(spec.files).reduce((sum, file) => sum + file.byteLength, 0);
      if (total > DEVICE_SERVICE_FILES_MAX_BYTES)
        throw new ToolError(
          `Service files total ${total} bytes. Use smaller files to reduce the combined size to ${DEVICE_SERVICE_FILES_MAX_BYTES} bytes or less.`,
        );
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
      if (plan.inline)
        return await dispatch({ ...probe, spec: { ...probe.spec, files: plan.inline } }, status);
      for (const chunk of plan.chunks) {
        await dispatch(chunk, (result) => assertDeviceServiceUploadAck(chunk, result));
      }
      return await dispatch({ ...probe, upload: plan.upload }, status);
    },

    async stopHostService(h, input, signal) {
      signal.throwIfAborted();
      const stop = parseHostServiceStop(input);
      const local = await checkAdmission(h);
      const { machineId, connectionId } = local.connection;
      if (!connectionId || machineId !== stop.machineId)
        throw new DeviceRequestNotSentError("The original host service enrollment is unavailable");
      const receipt = await serviceCall(
        ctx.dialIn,
        local.id,
        { op: "service.stopHost", ...stop },
        { expectedConnectionId: connectionId, deadlineMs: SERVICE_OP_DEADLINE_MS, signal },
        (result) => parseHostServiceStop(result, stop),
      );
      const current = await checkAdmission(local);
      if (
        current.connection.machineId !== machineId ||
        current.connection.connectionId !== connectionId
      )
        throw new SandboxOperationOutcomeUnknownError(
          "The host service connection changed during stop",
        );
      signal.throwIfAborted();
      return receipt;
    },

    async stopService(h, name, signal) {
      const l = await checkAdmission(h);
      await serviceCall(
        ctx.dialIn,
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
      const l = await checkAdmission(h);
      return await serviceCall(
        ctx.dialIn,
        l.id,
        { op: "service.status", name },
        { expectedConnectionId: l.connection.connectionId, deadlineMs: OP_DEADLINE_MS, signal },
        (result) => statusOf(result, name),
      );
    },

    async syncServiceNetwork(h, input, signal) {
      signal.throwIfAborted();
      const snapshot = parseServiceNetworkSnapshot(input);
      const l = await checkAdmission(h);
      if (l.connection.consent.epoch !== snapshot.epoch)
        throw new SandboxGoneError("Service network enrollment changed");
      const id = l.connection.connectionId;
      // The kernel budgets preparation and dispatch and the device enforces the lease.
      // Preserve the absolute expiry across clocks and pass through the kernel's cancellation.
      const ack = await serviceCall(
        ctx.dialIn,
        l.id,
        { op: "service.network", ...snapshot },
        {
          expectedConnectionId: id,
          deadlineMs: SERVICE_OP_DEADLINE_MS,
          signal,
        },
        (result) => parseServiceNetworkAck(result, snapshot),
      );
      const current = await checkAdmission(l);
      if (
        current.connection.consent.epoch !== snapshot.epoch ||
        current.connection.connectionId !== id
      )
        throw new SandboxGoneError("Stale service network receipt");
      signal.throwIfAborted();
      return ack;
    },

    async serviceRequest(h, name, body, o) {
      const route = o.route === undefined ? undefined : parseServiceNetworkRoute(o.route);
      if (route && o.admission !== undefined)
        throw new TypeError("Cannot mix network routing with host admission");
      const l = await checkAdmission(h);
      const admission = o.admission === undefined ? undefined : parseServiceAdmission(o.admission);
      if (
        admission &&
        (admission.service !== name ||
          admission.deviceId !== h.id ||
          l.connection.orgId !== admission.orgId)
      )
        throw new TypeError("Service admission does not match the device, organization or service");
      return await serviceCall(
        ctx.dialIn,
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
    },

    async openStream(h, target, signal) {
      const l = await checkAdmission(h);
      return await ctx.dialIn.openStream(
        l.id,
        { service: target.service },
        { expectedConnectionId: l.connection.connectionId, signal },
      );
    },
  };
}
