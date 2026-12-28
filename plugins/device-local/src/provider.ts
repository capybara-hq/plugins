import {
  CLOCK_SKEW_MS,
  type DeviceFence,
  DeviceOfflineError,
  type DeviceProvider,
  DeviceRequestNotSentError,
  deviceExecTagTime,
  type ExtensionContext,
  isDeviceOfflineError,
  parseExecRequest,
  parseLowerCeiling,
  parseLowerCeilingAck,
  parseTreeStop,
  SandboxGoneError,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
  type SandboxRoots,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { type DeviceOp, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  activate,
  allocateFileSystem,
  deleteFileSystem,
  reserve,
  reserveDestroy,
  retire,
} from "./bindings.js";
import { EXEC_DEADLINE_MARGIN_MS, machineCall, OP_DEADLINE_MS } from "./frames.js";
import { type AdmittedDevice, createServiceMethods } from "./provider-services.js";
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

/** The handle as a local one, or the kernel rebuilds the instance (a handle it cannot use). */
function requireLocal(h: SandboxHandle): LocalDeviceHandle {
  const l = localHandle(h);
  if (!l) throw new SandboxGoneError("The instance handle is not a connected machine's instance");
  return l;
}

export type DeviceLocalLifecycle = Omit<DeviceProvider, "report" | "dialIn">;

type ProviderCtx = Pick<ExtensionContext, "dialIn" | "log"> &
  Partial<Pick<ExtensionContext, "devices">>;
type ProviderRuntime = ReturnType<typeof createRuntime>;

async function runKill(
  rt: ProviderRuntime,
  ...[h, { tags }, signal]: Parameters<DeviceProvider["kill"]>
): Promise<{ killed: string[]; stopped: string[] }> {
  signal.throwIfAborted();
  const requested = [...tags];
  parseDeviceFrame({ op: "kill", args: { tags: requested } }, "req");
  // Protocol 8 operation IDs lack the UUIDv7 start fence. Never infer
  // that a legacy command stopped from a new tombstone for its ID.
  if (requested.some((tag) => deviceExecTagTime(tag) === null)) {
    throw new TypeError("Invalid command tag: expected a lowercase UUIDv7");
  }
  const admitted = await rt.checkAdmission(h);
  const killed: string[] = [];
  const stopped: string[] = [];
  // Allow room for both arrays even when every requested command is running.
  const cap = await frameCapacity(rt.ctx.dialIn, h.id);
  const batchSize = Math.floor((cap - 1024) / (2 * 67));
  if (batchSize < 1) {
    throw new ToolError(
      "The negotiated frame cannot carry a stop acknowledgement. Ask the administrator to check the device frame limit.",
    );
  }
  for (let i = 0; i < requested.length; i += batchSize) {
    const batch = requested.slice(i, i + batchSize);
    try {
      await rt.verifyHolder(admitted);
    } catch (error) {
      if (i === 0) {
        throw new DeviceRequestNotSentError("The machine changed before the first stop batch");
      }
      throw error;
    }
    const result = await rt.call(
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
      if (list.some((tag) => !expected.has(tag)) || new Set(list).size !== list.length) {
        throw new ToolError(
          "The machine returned an invalid stop acknowledgement. Check the command status before taking further action.",
        );
      }
    }
    killed.push(...result.killed);
    stopped.push(...result.stopped);
  }
  await rt.verifyHolder(admitted);
  return { killed, stopped };
}

// Capture the admitted holder before waiting on the lifecycle lock, then revalidate
// both identities under it. The channel can still be resolving the same socket when a
// different replica reserves a replacement, so keep the lock through the reply.
async function runTransition<Op extends "resume" | "suspend">(
  rt: ProviderRuntime,
  h: SandboxHandle,
  op: Op,
  args: object,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const l = localHandle(h);
  if (!l) return;
  const admitted = await rt.store.change(h.id, ({ binding, connection }) => {
    if (binding?.generation !== l.generation || binding.status !== "active") {
      return { result: undefined };
    }
    if (!connection) throw new DeviceOfflineError(h.id);
    return { result: connection.connectionId };
  });
  if (admitted === undefined) return;
  return rt.store.lifecycle(h.id, async ({ binding, connection }) => {
    if (binding?.generation !== l.generation || binding.status !== "active") return;
    if (connection?.connectionId !== admitted) {
      throw new DeviceRequestNotSentError(
        "The machine reconnected before the power request could be sent",
      );
    }
    return rt.call(h.id, op, args, {
      expectedConnectionId: admitted,
      signal,
      deadlineMs: OP_DEADLINE_MS,
    });
  });
}

async function runDestroy(
  rt: ProviderRuntime,
  id: string,
  generation: string | undefined,
  signal: AbortSignal,
  fence: DeviceFence | null,
): Promise<void> {
  signal.throwIfAborted();
  const reserved = await reserveDestroy(rt.store, id, generation, fence);
  if (!reserved) return;
  await rt.store.lifecycle(id, async ({ binding, connection }) => {
    if (
      binding?.generation !== reserved.generation ||
      binding.status !== "destroying" ||
      connection?.connectionId !== reserved.connectionId
    ) {
      throw new SandboxGoneError("Device changed during cleanup");
    }
    await rt.call(
      id,
      "destroy",
      {},
      { expectedConnectionId: reserved.connectionId, signal, deadlineMs: OP_DEADLINE_MS },
    );
  });
  await retire(rt.store, id, reserved.generation, fence);
}

async function runCreate(
  rt: ProviderRuntime,
  { name, fileSystem, limits, rules, fence, signal }: Parameters<DeviceProvider["create"]>[0],
): Promise<LocalDeviceHandle> {
  signal.throwIfAborted();
  const id = deviceIdOfName(name);
  if (!id) throw new Error("The instance does not belong to this file system");
  const { args } = parseDeviceFrame({ op: "create", args: { limits, rules } }, "req");
  const { generation, connectionId } = await reserve(rt.store, id, fence, rt.now, fileSystem.id);
  const { roots } = await rt.store.lifecycle(id, ({ binding, connection }) => {
    if (
      binding?.generation !== generation ||
      binding.status !== "pending" ||
      connection?.connectionId !== connectionId
    ) {
      throw new SandboxGoneError("Device changed during creation");
    }
    return rt.call(id, "create", args, {
      signal,
      deadlineMs: OP_DEADLINE_MS,
      expectedConnectionId: connectionId,
    });
  });
  await activate(rt.store, id, generation, connectionId);
  return { id, roots, generation };
}

async function runExec(
  rt: ProviderRuntime,
  ...[h, req, signal]: Parameters<DeviceProvider["exec"]>
) {
  signal.throwIfAborted();
  const { tag, timeoutMs } = req;
  rt.checkStart(tag);
  const { args } = parseDeviceFrame({ op: "exec", args: req }, "req");
  const l = await rt.checkAdmission(h);
  signal.throwIfAborted();
  try {
    const result = await rt.call(l.id, "exec", args, {
      expectedConnectionId: l.connection.connectionId,
      signal,
      deadlineMs: timeoutMs + EXEC_DEADLINE_MARGIN_MS,
    });
    await rt.verifyHolder(l);
    return result;
  } catch (error) {
    if (!signal.aborted) throw error;
    // The channel drops a cancelled response. Confirm that the exact tag is fenced
    // before reporting an interrupted command, even if the original frame was delayed.
    const result = await runKill(rt, l, { tags: [tag] }, AbortSignal.timeout(4000));
    if (!result.stopped.includes(tag)) {
      throw new SandboxOperationOutcomeUnknownError(
        "The machine has not confirmed the aborted command stopped",
      );
    }
    return { stdout: "", stderr: "", exitCode: null, timedOut: false, truncated: false };
  }
}

async function runLowerCeiling(
  rt: ProviderRuntime,
  ...[{ deviceId, orgId }, input, signal]: Parameters<NonNullable<DeviceProvider["lowerCeiling"]>>
) {
  signal.throwIfAborted();
  const lower = parseLowerCeiling(input);
  const c = await rt.store.connectionOf(deviceId, orgId);
  if (!c?.connectionId || c.consent.epoch !== lower.epoch) {
    throw new Error("The local consent has changed");
  }
  const { connectionId, machineId, consent } = c;
  const expected = { ...consent, ...lower };
  if (lower.revision === consent.revision) parseLowerCeilingAck(consent, expected);
  const reply = await rt.call(deviceId, "lowerCeiling", lower, {
    expectedConnectionId: connectionId,
    signal,
    deadlineMs: OP_DEADLINE_MS,
  });
  const current = await rt.store.connectionOf(deviceId, orgId);
  if (
    current?.connectionId !== connectionId ||
    current.machineId !== machineId ||
    current.consent.epoch !== lower.epoch
  ) {
    throw new Error("The connection changed during the reduction");
  }
  signal.throwIfAborted();
  if (lower.revision === consent.revision || lower.revision === consent.revision + 1) {
    return parseLowerCeilingAck(reply, expected);
  }
  // A hello may predate multiple reductions or follow a later local change.
  // The wire parser already validated the full report. Only the kernel's
  // persisted expectation can verify an untouched switch across this gap.
  if (
    reply.epoch !== lower.epoch ||
    reply.revision !== lower.revision ||
    (lower.outsideSandbox === false && reply.outsideSandbox) ||
    (lower.hostServices === false && reply.hostServices)
  ) {
    throw new TypeError("Ceiling acknowledgement does not match the issued reduction");
  }
  return reply;
}

function createRuntime(ctx: ProviderCtx, store: DeviceLocalStore, now: () => number) {
  // Isolated setup registers the provider without access to the kernel's dial-in channel.
  const call = machineCall({ request: (...args) => ctx.dialIn.request(...args) });
  const checkAdmission = async (h: SandboxHandle): Promise<AdmittedDevice> => {
    const l = { ...requireLocal(h) };
    const { binding: b, connection } = await store.change(l.id, ({ binding, connection }) => ({
      result: { binding, connection },
    }));
    if (b?.status !== "active" || b.generation !== l.generation) {
      throw new SandboxGoneError("The device no longer holds this instance generation");
    }
    if (!connection) throw new DeviceOfflineError(l.id);
    return { ...l, connection };
  };
  // A reply from an old socket cannot prove the current holder's outcome.
  const verifyHolder = async (admitted: AdmittedDevice): Promise<void> => {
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
    ) {
      throw new SandboxOperationOutcomeUnknownError(
        "The machine connection changed during the operation",
      );
    }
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
    if (time === null || time > now() + CLOCK_SKEW_MS) {
      throw new TypeError("Expected a lowercase UUIDv7 tag within the clock skew limit");
    }
  };
  return { ctx, store, call, now, checkAdmission, verifyHolder, send, checkStart };
}

export function createDeviceLocalProvider(
  ctx: ProviderCtx,
  store: DeviceLocalStore,
  opts: { now?: () => number } = {},
): DeviceLocalLifecycle {
  const now = opts.now ?? Date.now;
  const rt = createRuntime(ctx, store, now);
  const serviceMethods = createServiceMethods({
    getDialIn: () => ctx.dialIn,
    now,
    checkAdmission: rt.checkAdmission,
    frameCapacity: (deviceId) => frameCapacity(ctx.dialIn, deviceId),
  });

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
    create: (req) => runCreate(rt, req),
    async resume(h, { rules }, signal) {
      const result = await runTransition(rt, h, "resume", { rules }, signal);
      if (!result) return "gone";
      await rt.checkAdmission(h);
      return result.state;
    },
    async suspend(h, signal) {
      await runTransition(rt, h, "suspend", {}, signal);
    },
    async destroy(h, signal, fence) {
      signal.throwIfAborted();
      const l = localHandle(h);
      if (l) await runDestroy(rt, h.id, l.generation, signal, fence);
    },
    async destroyByName(name, signal, fence) {
      signal.throwIfAborted();
      const id = deviceIdOfName(name);
      if (id) await runDestroy(rt, id, undefined, signal, fence);
    },
    exec: (h, req, signal) => runExec(rt, h, req, signal),
    async startBackground(h, req, signal) {
      signal.throwIfAborted();
      const parsed = parseExecRequest(req);
      rt.checkStart(parsed.tag);
      return rt.send(
        h,
        "backgroundStart",
        parsed,
        signal,
        parsed.timeoutMs + EXEC_DEADLINE_MARGIN_MS,
      );
    },
    backgroundStatus: (h, args, signal) => rt.send(h, "backgroundStatus", args, signal),
    async backgroundTail(h, args, signal) {
      const tail = await rt.send(h, "backgroundTail", args, signal);
      if (tail.nextByte < args.fromByte || tail.nextByte - args.fromByte > args.maxBytes) {
        throw new ToolError(
          "Invalid output cursor from the machine. Retry the read from the last confirmed offset.",
        );
      }
      return tail;
    },
    kill: (h, req, signal) => runKill(rt, h, req, signal),
    async readFile(h, { path, maxBytes, rules }, signal) {
      signal.throwIfAborted();
      const cap = await frameCapacity(ctx.dialIn, h.id);
      const limit = Math.min(maxBytes, maxReadBytes(cap));
      const r = await rt.send(h, "readFile", { path, maxBytes: limit, rules }, signal);
      if (!r) return null;
      const data = bytesOf(r.dataB64);
      if (data.length > limit || b64Of(data) !== r.dataB64) {
        throw new ToolError("Invalid file data from the machine. Retry the file read.");
      }
      return { data, truncated: r.truncated };
    },
    async writeFile(h, { path, bytes, rules }, signal) {
      signal.throwIfAborted();
      const cap = await frameCapacity(ctx.dialIn, h.id);
      if (bytes.byteLength > maxReadBytes(cap)) {
        throw new ToolError("The file is too large for the connected machine. Use smaller writes.");
      }
      await rt.send(h, "writeFile", { path, dataB64: b64Of(bytes), rules }, signal);
    },
    stat: (h, args, signal) => rt.send(h, "stat", args, signal),
    list: (h, path, { signal, limit }) => rt.send(h, "list", { path, limit }, signal),
    scan: (h, base, { signal }) => rt.send(h, "scan", { base }, signal),
    async stopTree(h, input, signal) {
      const tree = parseTreeStop(input);
      const result = await rt.send(h, "stopTree", tree, signal);
      return parseTreeStop(result, tree);
    },
    lowerCeiling: (target, input, signal) => runLowerCeiling(rt, target, input, signal),
    ...serviceMethods,
  };
}
