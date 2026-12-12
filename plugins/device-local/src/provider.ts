import {
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  DeviceOfflineError,
  type DeviceProvider,
  type DeviceServiceNetwork,
  type DeviceServiceStatus,
  type DeviceSignedResult,
  deviceServiceFilesDigest,
  type ExecResult,
  type ExtensionContext,
  type FileSystemHandle,
  isDeviceOfflineError,
  parseSandboxBrowseScope,
  parseSandboxOperationScope,
  parseSandboxPreparationScope,
  type SandboxBackground,
  type SandboxBrowse,
  type SandboxBrowseScope,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  type SandboxOperation,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
  type SandboxPreparation,
  type SandboxPreparationScope,
  type SandboxRoots,
  SandboxScopeValidationError,
  StaleFenceError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { BackgroundReadOutputResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { createInstanceBindings } from "./bindings.js";
import {
  EXEC_DEADLINE_MARGIN_MS,
  HOST_SERVICE_ENSURE_DEADLINE_MS,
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

/** The most bytes one managed-output read or tail carries (the background contract's bound). */
const OUTPUT_READ_BYTES = 65_536;

const NAME_PREFIX = "cap-device-";

/**
 * The handle of a device's instance on its machine: the device id (one instance per device), the
 * roots the machine reported at `create`, the org's limits the kernel created it with, and the
 * generation bound at `create`. The limits in force are the binding's stored ones (`update`
 * replaces them; the kernel keeps the handle as `create` returned it): `limits` here only stands
 * for a binding row that stores none.
 */
export interface LocalDeviceHandle extends SandboxHandle {
  roots: SandboxRoots;
  limits: SandboxLimits;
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
  return l.roots && l.limits && typeof l.generation === "string"
    ? (h as LocalDeviceHandle)
    : undefined;
}

const sameRoots = (a: SandboxRoots, b: SandboxRoots): boolean =>
  a.workspace === b.workspace && a.skills === b.skills && a.tmp === b.tmp;

const bytesOf = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, "base64"));
const b64Of = (data: Uint8Array): string => Buffer.from(data).toString("base64");

/** A raw method: a protocol 8 machine runs work only under an admitted operation scope. */
const refuseRaw =
  (method: string) =>
  async (..._args: unknown[]): Promise<never> => {
    throw new SandboxPermissionUnsupportedError(
      `${method} without an operation scope is not available on a connected machine; run it through an admitted operation scope`,
    );
  };

/**
 * The scope of a device with an owner: it must carry the operation's rules, with write roots (never
 * the whole instance) and the public network open. Anything else is the kernel's scope error
 * (`SandboxScopeValidationError`), refused before a request is built or sent; the protocol 8
 * request parser would refuse it as a bare protocol error.
 */
function requireOwnerRules(scope: SandboxOperationScope): SandboxOperationScope {
  const { rules } = scope;
  if (rules === undefined)
    throw new SandboxScopeValidationError(
      "A connected machine takes the operation's rules (scope.rules), not a filesystem and network scope",
    );
  if (rules.writeRoots === "instance")
    throw new SandboxScopeValidationError(
      "A connected machine takes write roots in the operation's rules, never the whole instance",
    );
  if (rules.publicNetwork !== "open")
    throw new SandboxScopeValidationError(
      "A connected machine keeps the public network open; its rules cannot carry an allowlist",
    );
  return scope;
}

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

/** The provider without its report, permission support and dial-in handler (Task 17's parts). */
export type DeviceLocalLifecycle = Omit<DeviceProvider, "report" | "permissionSupport" | "dialIn">;

/**
 * `device-provider@1` for devices served by a machine connected with `capybara-device`: every
 * operation runs on the device's machine through `ctx.dialIn` (protocol 8), with the operation's
 * rules (`scope.rules`) passed to the machine as the kernel sent them. The file system is the
 * device's directories on the machine, which belong to the machine's owner: `createFileSystem`
 * touches nothing and `destroyFileSystem` only forgets the device's rows. Deleting the device
 * revokes the machine's credential in the kernel; the machine then deletes only its credential
 * file, and the workspace (`~/.capybara/workspace/<device id>`) and internal directory
 * (`~/.capybara/devices/<device id>`) stay for the owner to delete.
 *
 * Every instance generation is bound before use ({@link createInstanceBindings}): `create` binds a
 * new one, `resume` re-verifies the bound one. `suspend` and `destroy` end the generation's tracked
 * background work on the machine (files kept), so the kernel's idle suspension and limits recreate
 * never leave machine work running untracked; neither fails while the machine is offline (the next
 * `resume` or `create` ends it before anything else runs).
 */
export function createDeviceLocalProvider(
  ctx: Pick<ExtensionContext, "dialIn" | "log"> & Partial<Pick<ExtensionContext, "devices">>,
  store: DeviceLocalStore,
  opts: { now?: () => number } = {},
): DeviceLocalLifecycle {
  const call = machineCall(ctx.dialIn);
  const bindings = createInstanceBindings(call, store, opts.now);
  /**
   * Before a call on an existing instance reaches the machine: the handle is this provider's and
   * the device has a bound generation that is the handle's (`SandboxGoneError` otherwise: the
   * kernel recreates the instance). Nothing is sent. Only stops (`stopService`,
   * `background.stop`) skip it, so ending work never waits for a binding.
   */
  const checkAdmission = async (h: SandboxHandle): Promise<LocalDeviceHandle> => {
    const l = requireLocal(h);
    const binding = await store.binding(l.id);
    if (!binding)
      throw new SandboxGoneError("The device's machine holds no instance generation for it");
    if (binding.generation !== l.generation)
      throw new SandboxGoneError("The device's machine no longer holds this instance generation");
    return l;
  };
  /** One operation under its admitted scope, sent to the machine unchanged (its rules too). */
  const scopedCall = async (
    h: LocalDeviceHandle,
    op: Parameters<typeof call>[1],
    scope: SandboxOperationScope | SandboxBrowseScope | SandboxPreparationScope,
    args: Record<string, unknown>,
    opts: Parameters<typeof call>[3],
  ) => {
    await checkAdmission(h);
    return await call(h.id, op, { ...args, scope }, opts);
  };

  /**
   * The machine's `create`: it drops the bound generation's tracked background work (exact stops
   * by reference, files kept) and answers the device directory's roots. The only protocol 8
   * operation that ends a generation's work without stopping the program.
   */
  const machineCreate = async (
    deviceId: string,
    limits: SandboxLimits,
    signal: AbortSignal,
  ): Promise<SandboxRoots> =>
    (
      (await call(deviceId, "create", { limits }, { deadlineMs: OP_DEADLINE_MS, signal })) as {
        roots: SandboxRoots;
      }
    ).roots;

  /**
   * `suspend` / `destroy`: ends the generation's background work when the machine is online. A
   * failure is logged, never thrown: the kernel treats every background task of a suspended or
   * destroyed instance as finished, and the next `resume` or `create` ends what is left first.
   */
  const endGenerationWork = async (
    h: SandboxHandle,
    signal: AbortSignal,
    why: "suspend" | "destroy",
  ): Promise<void> => {
    signal.throwIfAborted();
    const l = localHandle(h);
    if (!l) return;
    try {
      // an older handle never ends the live generation's work: only the device's bound one
      const b = await store.binding(l.id);
      if (b?.generation !== l.generation) return;
      if (!(await ctx.dialIn.online(l.id))) return;
      await machineCreate(l.id, b.limits ?? l.limits, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (!isDeviceOfflineError(e))
        ctx.log.warn(`could not end the device's work on its machine at ${why}`, {
          deviceId: l.id,
          error: e instanceof Error ? e.message : String(e),
        });
    }
  };

  /**
   * Before an operation reaches the machine: the handle's generation must be the device's bound
   * one and its binding attested by the machine's last hello. Otherwise the machine will never
   * serve it again (a newer generation, or the program restarted unbound, typically after an
   * upgrade): `SandboxGoneError`, on which the kernel recreates the instance (a new generation
   * bound under the machine's current runtime). Nothing is sent to the machine.
   */
  const assertLive = async (h: SandboxHandle): Promise<LocalDeviceHandle> => {
    const l = requireLocal(h);
    const b = await store.binding(l.id);
    if (!b || b.generation !== l.generation)
      throw new SandboxGoneError("The device's machine no longer holds this instance generation");
    if (b.unattested)
      throw new SandboxGoneError(
        "The machine restarted without this instance's binding (for example after an upgrade)",
      );
    // the limits in force: the binding's, which `update` replaces
    return b.limits ? { ...l, limits: b.limits } : l;
  };

  /** The limits the handle's generation enforces now: its binding's, else the handle's own. */
  const limitsInForce = async (l: LocalDeviceHandle): Promise<SandboxLimits> => {
    const b = await store.binding(l.id);
    return b?.generation === l.generation && b.limits ? b.limits : l.limits;
  };

  /** Refuses a lifecycle call whose fence token is lower than the device's stored one. */
  const assertFence = async (
    deviceId: string,
    fence: { token: number } | null | undefined,
    op: string,
  ): Promise<void> => {
    if (fence === null || fence === undefined) return;
    const held = (await store.binding(deviceId))?.fenceToken;
    if (held !== undefined && held > fence.token)
      throw new StaleFenceError(
        `device-local: the device ${deviceId} holds fence ${held}; ${op} carries ${fence.token}`,
        { current: held },
      );
  };

  /** The scoped native methods of one operation, relayed under `prefix` with their scope. */
  const native = (
    h: LocalDeviceHandle,
    scope: SandboxOperationScope | SandboxBrowseScope | SandboxPreparationScope,
    prefix: "" | "prepare" | "browse",
    factorySignal: AbortSignal,
  ): Omit<Required<SandboxOperation>, "exec"> => {
    const send = (op: string, args: Record<string, unknown>, signal: AbortSignal) =>
      scopedCall(
        h,
        (prefix ? prefix + op.charAt(0).toUpperCase() + op.slice(1) : op) as never,
        scope,
        args,
        { deadlineMs: OP_DEADLINE_MS, signal: AbortSignal.any([factorySignal, signal]) },
      );
    return {
      readFile: async (path, o) => {
        const cap = await frameCapacity(ctx.dialIn, h.id);
        const maxBytes = Math.min(o.maxBytes, maxReadBytes(cap));
        const r = (await send("readFile", { path, maxBytes }, o.signal)) as {
          dataB64: string;
          truncated: boolean;
        } | null;
        return r === null ? null : { data: bytesOf(r.dataB64), truncated: r.truncated };
      },
      writeFile: async (path, data, signal) => {
        const cap = await frameCapacity(ctx.dialIn, h.id);
        if (data.byteLength > maxReadBytes(cap))
          throw new ToolError(
            `The file is too large to send to the connected machine in one piece (${data.byteLength} bytes, at most ${maxReadBytes(cap)}); use smaller writes, or ask a platform admin to raise the dial-in frame limit`,
          );
        await send("writeFile", { path, dataB64: b64Of(data) }, signal);
      },
      stat: async (path, signal) =>
        (await send("stat", { path }, signal)) as Awaited<ReturnType<SandboxOperation["stat"]>>,
      list: async (path, o) =>
        (await send("list", { path, limit: o.limit }, o.signal)) as Awaited<
          ReturnType<NonNullable<SandboxOperation["list"]>>
        >,
      scan: async (base, o) =>
        (await send("scan", { base }, o.signal)) as Awaited<
          ReturnType<NonNullable<SandboxOperation["scan"]>>
        >,
    };
  };

  const background: SandboxBackground = {
    start: async (h, input, args) => {
      const scope = requireOwnerRules(parseSandboxOperationScope(input));
      const l = await assertLive(h);
      // the machine knows its bound generation: the kernel's generation never goes on the wire
      const { signal, instanceGeneration: _generation, ...rest } = args;
      signal.throwIfAborted();
      return (await scopedCall(l, "backgroundStart", scope, rest, {
        deadlineMs: args.timeoutMs + EXEC_DEADLINE_MARGIN_MS,
        signal,
      })) as Awaited<ReturnType<SandboxBackground["start"]>>;
    },
    status: async (h, ref, signal) => {
      await checkAdmission(h);
      return (await call(
        h.id,
        "backgroundStatus",
        { ref },
        { deadlineMs: OP_DEADLINE_MS, signal },
      )) as Awaited<ReturnType<SandboxBackground["status"]>>;
    },
    readOutput: async (h, ref, o) => {
      o.signal.throwIfAborted();
      const cap = await frameCapacity(ctx.dialIn, h.id);
      const maxBytes = Math.min(o.maxBytes, OUTPUT_READ_BYTES, maxReadBytes(cap));
      await checkAdmission(h);
      const r = (await call(
        h.id,
        "backgroundReadOutput",
        { ref, offset: o.offset, maxBytes },
        { deadlineMs: OP_DEADLINE_MS, signal: o.signal },
      )) as BackgroundReadOutputResult;
      if ("unavailable" in r) return r;
      return {
        data: bytesOf(r.dataB64),
        offset: r.offset,
        nextOffset: r.nextOffset,
        totalBytes: r.totalBytes,
      };
    },
    tail: async (h, ref, o) => {
      const cap = await frameCapacity(ctx.dialIn, h.id);
      await checkAdmission(h);
      const r = (await call(
        h.id,
        "backgroundTail",
        { ref, maxBytes: Math.min(o.maxBytes, OUTPUT_READ_BYTES, maxReadBytes(cap)) },
        { deadlineMs: OP_DEADLINE_MS, signal: o.signal },
      )) as { dataB64: string; truncated: boolean } | { unavailable: "lost" | "expired" };
      return "unavailable" in r ? r : { data: bytesOf(r.dataB64), truncated: r.truncated };
    },
    stop: async (h, ref, o) =>
      (await call(
        h.id,
        "backgroundStop",
        { ref, graceMs: o.graceMs },
        { deadlineMs: OP_DEADLINE_MS, signal: o.signal },
      )) as Awaited<ReturnType<SandboxBackground["stop"]>>,
  };

  return {
    concurrentExec: true,
    networkAllowlist: true,
    sessionIsolation: false,

    operation: async (h, input, signal) => {
      const scope = requireOwnerRules(parseSandboxOperationScope(input));
      const l = await assertLive(h);
      const methods = native(l, scope, "", signal);
      return {
        ...methods,
        exec: async (args) => {
          const { signal: callSignal, ...rest } = args;
          const combined = AbortSignal.any([signal, callSignal]);
          combined.throwIfAborted();
          // the machine's private-network report (`asks`, `privateAccess`) passes on as parsed
          return (await scopedCall(l, "exec", scope, rest, {
            deadlineMs: args.timeoutMs + EXEC_DEADLINE_MARGIN_MS,
            signal: combined,
          })) as ExecResult;
        },
      };
    },
    prepare: async (h, input, signal) => {
      const scope = parseSandboxPreparationScope(input);
      const l = await assertLive(h);
      const n = native(l, scope, "prepare", signal);
      return {
        readFile: n.readFile,
        writeFile: n.writeFile,
        stat: n.stat,
      } satisfies SandboxPreparation;
    },
    browse: async (h, input, signal) => {
      const scope = parseSandboxBrowseScope(input);
      const l = await assertLive(h);
      const n = native(l, scope, "browse", signal);
      return { stat: n.stat, list: n.list, scan: n.scan } satisfies SandboxBrowse;
    },
    revokeOperation: async (h, ref, signal) => {
      await call(h.id, "revokeOperation", { ref }, { deadlineMs: OP_DEADLINE_MS, signal });
    },
    // Owed operations belong to the device even when it has no bound instance.
    async deliverSigned({ deviceId }, op, signal) {
      return (await call(deviceId, "signed", op, {
        deadlineMs: OP_DEADLINE_MS,
        signal,
      })) as DeviceSignedResult;
    },
    background,

    async createFileSystem(args): Promise<FileSystemHandle> {
      args.signal.throwIfAborted();
      const id = deviceIdOfName(args.name);
      if (id === undefined) throw new Error(`not a device name: ${args.name}`);
      return { id };
    },

    /**
     * The device is deleted: its rows go (connection and binding). The files are the machine
     * owner's: nothing is sent to the machine (never a machine stop).
     */
    async destroyFileSystem(fs, signal) {
      signal.throwIfAborted();
      await store.forget(fs.id);
    },

    async destroyFileSystemByName(_name, signal) {
      signal.throwIfAborted();
    },

    /**
     * Asks the machine for a new instance (it ends the older generation's background work), then
     * commits and binds the next generation before the handle is handed out.
     */
    async create(args): Promise<LocalDeviceHandle> {
      const id = args.fileSystem.id;
      if (deviceIdOfName(args.name) !== id)
        throw new Error(`instance ${args.name} does not belong to file system ${id}`);
      // a stale holder is refused before the machine is asked (a read: the commit below compares
      // again in its locked transaction); without a fence (an older kernel) nothing is compared
      // and the new generation stores 0
      const fence = args.fence?.token;
      await assertFence(id, args.fence, "create");
      const roots = await machineCreate(id, args.limits, args.signal);
      const binding = await bindings.bindNew(id, args.signal, { limits: args.limits, fence });
      return { id, roots, limits: args.limits, generation: binding.generation };
    },

    /**
     * Applies new limits to the running generation without recreating it, a store write only:
     * every command carries its operation's rules instead, and the next `ensureService` sends the
     * stored network, on which the machine restarts a running service started with another. A
     * network widening (every enforced host still allowed) is stored with the new resources and
     * `updated`; a narrowing or a call without a fence answers `recreate`, since a running
     * service could still reach a removed host. A token lower than the stored one is refused with
     * `StaleFenceError`, checked and stored in one step.
     */
    async update(h, limits, signal, fence) {
      signal.throwIfAborted();
      const l = requireLocal(h);
      if (fence === undefined) return "recreate";
      const answer = await store.updateLimits(l.id, l.generation, limits, fence.token, l.limits);
      if (answer === "gone")
        throw new SandboxGoneError("The device's machine no longer holds this instance generation");
      return answer;
    },

    /**
     * Needs the machine online. Ends any background work a suspension could not reach (the machine
     * was offline then), then re-verifies the generation's binding. `gone` (the kernel recreates the
     * instance) when the handle is not this provider's, the machine's hello did not attest the
     * generation (unattested: answered at once, with no round trip), the device directory's roots
     * changed (a new login into another directory), or the generation can never be bound
     * again.
     */
    async resume(h, signal) {
      signal.throwIfAborted();
      const l = localHandle(h);
      if (!l) return "gone";
      if (!(await ctx.dialIn.online(l.id))) throw new DeviceOfflineError(l.id);
      const current = await store.binding(l.id);
      if (current?.generation !== l.generation) return "gone";
      // the machine came back without this binding (its program restarted unbound, typically
      // upgraded to another runtime): it never serves the generation again, so nothing is asked
      if (current.unattested) return "gone";
      const roots = await machineCreate(l.id, current.limits ?? l.limits, signal);
      if (!sameRoots(roots, l.roots)) return "gone";
      return (await bindings.rebind(l.id, l.generation, signal)) === "bound" ? "resumed" : "gone";
    },

    async suspend(h, signal) {
      await endGenerationWork(h, signal, "suspend");
    },

    async destroy(h, signal, fence) {
      signal.throwIfAborted();
      const l = localHandle(h);
      // a stale holder never ends the work of the generation a newer holder uses
      if (l && (await store.binding(l.id))?.generation === l.generation)
        await assertFence(l.id, fence, "destroy");
      await endGenerationWork(h, signal, "destroy");
    },

    /**
     * No handle, so no limits to send with the machine's `create`: nothing to do. The next
     * `create` ends the older generation's work before it binds a new one.
     */
    async destroyByName(_name, signal) {
      signal.throwIfAborted();
    },

    /** A protocol 8 machine has no broad kill: the kernel revokes exact operations instead. */
    async killAll(_h, signal) {
      signal.throwIfAborted();
    },

    async killTagged(_h, _tags, signal) {
      signal.throwIfAborted();
    },

    /**
     * Starts the service on the machine (or finds it running) with the network the generation
     * enforces now (the binding's limits, which `update` replaces), which the machine compares
     * with the running service's and restarts it on a change (from the spec it launched).
     * `ifRunning` starts nothing: a stopped service answers `stopped`.
     *
     * A host spec (`spec.host`) goes only to a machine that announced `hostServices` (else
     * `DeviceAccessError` `capability_missing`, nothing sent), with `host: true` on the body and
     * no `env`: the kernel's host gate decided before the call, and the machine starts it only on
     * files its owner allowed (else `consent_needed`, a `DeviceAccessError`
     * `host_consent_missing` naming what the owner does on the computer). Loopback ports the
     * kernel names are never sent: a device with an owner reaches localhost without grants.
     */
    async ensureService(h, spec, signal, o) {
      const l = requireLocal(h);
      const inForce = (await limitsInForce(l)).network;
      const features = (await store.state(l.id)).connection?.features ?? [];
      const host = spec.host === true && !o?.ifRunning;
      if (host && !features.includes("hostServices"))
        // the kernel's own code for a device that cannot run host services: it passes the
        // refusal on as is and drops the placement it wrote for this start
        throw new DeviceAccessError(
          "capability_missing",
          "This machine's capybara-device does not offer host services (they need macOS or Linux); update capybara-device on that machine, then retry",
        );
      const network: DeviceServiceNetwork = { kind: inForce.kind, hosts: [...inForce.hosts] };
      const ensure = async (
        body: Extract<Parameters<typeof serviceCall>[2], { op: "service.ensure" }>,
      ) => {
        await checkAdmission(l);
        return await serviceCall(
          ctx.dialIn,
          l.id,
          { ...body, ...(o?.approvals && { approvals: o.approvals }) },
          // a host start may wait for the owner's dialog on the machine
          {
            deadlineMs: "host" in body ? HOST_SERVICE_ENSURE_DEADLINE_MS : SERVICE_OP_DEADLINE_MS,
            signal,
          },
          (result) => statusOf(result, spec.name),
        );
      };
      // ifRunning finds a running service by its name: nothing to start, so no files and no retry.
      if (o?.ifRunning)
        return await ensure({
          op: "service.ensure",
          spec: { name: spec.name },
          network,
          ifRunning: true,
        });
      const filesDigest = deviceServiceFilesDigest(spec.files);
      const send = (files?: Record<string, string>) =>
        ensure({
          op: "service.ensure",
          network,
          spec: {
            name: spec.name,
            entry: spec.entry,
            args: spec.args,
            ...(files && { files }),
            // a host service runs with the machine user's login environment
            ...(spec.env && !host && { env: spec.env }),
          },
          filesDigest,
          ...(host && { host: true as const }),
        });
      // The digest goes first, so a machine that holds these files starts without them crossing
      // the relay (`files_needed` asks for them); an older machine, which does not know the digest
      // and answers `invalid`, gets the files once.
      try {
        return await send();
      } catch (e) {
        if (!(e instanceof ServiceOpRefusedError)) throw e;
      }
      // Encoded only now that the machine asked for them, and checked against the frame capacity
      // of the machine's connection, which would otherwise drop the oversized frame.
      const files: Record<string, string> = {};
      let size = 0;
      for (const [path, data] of Object.entries(spec.files)) {
        files[path] = b64Of(data);
        size += files[path].length + path.length;
      }
      const cap = await frameCapacity(ctx.dialIn, l.id);
      const approvalBytes = o?.approvals ? Buffer.byteLength(JSON.stringify(o.approvals)) : 0;
      if (size + approvalBytes + FRAME_ENVELOPE_BYTES > cap)
        throw new ToolError(
          `The service files for ${spec.name} (${size} bytes encoded, ${approvalBytes} bytes of approvals) do not fit in one frame of the connected machine (${cap} bytes); raise CAPYBARA_DEVICES__DIAL_IN__MAX_FRAME_BYTES on the deployment and the machine, or use a smaller service`,
        );
      return await send(files);
    },

    async stopService(h, name, signal) {
      const l = requireLocal(h);
      await serviceCall(
        ctx.dialIn,
        l.id,
        { op: "service.stop", name },
        { deadlineMs: SERVICE_OP_DEADLINE_MS, signal },
        parseServiceAck,
      );
    },

    async serviceStatus(h, name, signal) {
      const l = await checkAdmission(h);
      return await serviceCall(
        ctx.dialIn,
        l.id,
        { op: "service.status", name },
        { deadlineMs: OP_DEADLINE_MS, signal },
        (result) => statusOf(result, name),
      );
    },

    async serviceRequest(h, name, body, o) {
      const l = await checkAdmission(h);
      return await serviceCall(
        ctx.dialIn,
        l.id,
        {
          op: "service.request",
          name,
          body: b64Of(body),
          timeoutMs: o.timeoutMs,
          ...(o.approvals && { approvals: o.approvals }),
        },
        { deadlineMs: o.timeoutMs + EXEC_DEADLINE_MARGIN_MS, signal: o.signal },
        serviceReply,
      );
    },

    async openStream(h, target, signal) {
      const l = await checkAdmission(h);
      return await ctx.dialIn.openStream(l.id, { service: target.service }, { signal });
    },

    exec: refuseRaw("exec"),
    readFile: refuseRaw("readFile"),
    writeFile: refuseRaw("writeFile"),
    stat: refuseRaw("stat"),
    list: refuseRaw("list"),
    scan: refuseRaw("scan"),
  };
}
