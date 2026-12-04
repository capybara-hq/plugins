import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_ID_RE,
  type DevicesCtx,
  type DialInChannel,
  type DialInConnectionInfo,
  type DialInHandler,
  type ExtensionContext,
} from "@capybara-hq/plugin-sdk";
import {
  type DeviceHello,
  type DeviceRuntimeIdentity,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { OP_DEADLINE_MS, serviceCall } from "./frames.js";
import { applyOwnerReport, type OwnerReportOutcome } from "./owner-report.js";
import { reportMoved, sharedRootsOf } from "./report.js";
import {
  type Binding,
  type Connection,
  ConnectionOrganizationMismatch,
  type DeviceChange,
  type DeviceLocalStore,
  type DeviceState,
} from "./store.js";

/** A hello refusal: the kernel closes the connection with `code: message` (shown to the owner). */
export interface HelloRefusal {
  ok: false;
  code:
    | "local.invalid_hello"
    | "local.identity_mismatch"
    | "local.organization_mismatch"
    | "local.stale_owner_report"
    | "local.owner_report_conflict";
  message: string;
}

/** The kernel's device ids are UUIDs; anything else is not one of ours. */
const DEVICE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Generations this provider binds: decimal integers (`nextGeneration`), at most 16 digits. */
const GENERATION = /^[0-9]{1,16}$/;
/** The longest home directory a report carries (`DEVICE_REPORT_LIMITS.homeChars`). */
const MAX_HOME_CHARS = 4096;
/** The longest refusal message passed on (the kernel cuts the close reason anyway). */
const MAX_MESSAGE_CHARS = 200;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const refuse = (code: HelloRefusal["code"], message: string): HelloRefusal => ({
  ok: false,
  code,
  message: message.slice(0, MAX_MESSAGE_CHARS),
});

const organizationMismatch = () =>
  refuse(
    "local.organization_mismatch",
    "The device connection does not match its authenticated organization. Ask an administrator to check the device before reconnecting.",
  );

const sameRuntime = (a: DeviceRuntimeIdentity, b: DeviceRuntimeIdentity): boolean =>
  a.runtimeHash === b.runtimeHash &&
  a.helperHash === b.helperHash &&
  a.imageFingerprint === b.imageFingerprint;

/**
 * What a strictly parsed hello does to the device's rows, or why it is refused (then nothing is
 * written). Pure: the caller runs it under the device's lock.
 *
 * - **Runtime identity.** A hello naming the generation of the installed binding must attest the
 *   same runtime, helper and environment it was installed under (`local.identity_mismatch`
 *   otherwise), and may not name a generation this provider never committed. A hello that does not
 *   attest the installed binding (unbound: the program restarted, typically upgraded) marks it
 *   unattested: the machine will never serve that generation again, so the instance is gone and
 *   the kernel recreates it (which binds a new generation under the new runtime). One that attests
 *   it refreshes the binding's support with the hello's.
 * - **Machine.** `conn.machineId` is the kernel's id of the signed-in machine (its credential). A
 *   hello from another machine than the stored one (another login, on this computer or another)
 *   gets a fresh connection record: its owner report is recorded as is (a login restarts the
 *   sequence), the machine epoch moves on (so the report revision changes) and it never attests
 *   the installed binding (the old credential's generation is gone).
 * - **Owner report.** The same machine's hello goes through the owner-report rule: a stale or
 *   conflicting report is refused and nothing is recorded (restart the program or sign in again).
 */
export function decideHello(
  s: DeviceState,
  deviceId: string,
  hello: DeviceHello,
  conn: DialInConnectionInfo,
  now: string,
): HelloRefusal | DeviceChange<OwnerReportOutcome> {
  const stored = s.connection;
  if (stored && stored.orgId !== conn.orgId) return organizationMismatch();
  const gen = hello.instanceGeneration;
  if (gen !== null && !GENERATION.test(gen))
    return refuse(
      "local.invalid_hello",
      "The hello's instance generation is not a decimal integer",
    );
  if (hello.home !== undefined && hello.home.length > MAX_HOME_CHARS)
    return refuse("local.invalid_hello", "The hello's home directory is too long");
  const b = s.binding;
  if (gen !== null && b && BigInt(gen) > BigInt(b.generation))
    return refuse(
      "local.identity_mismatch",
      "The machine names an instance generation this deployment never bound; sign in again",
    );
  const sameMachine = stored !== null && stored.machineId === conn.machineId;
  const installed = b?.status === "installed" ? b.installed : undefined;
  // no stored record (an unreadable one) cannot tell another machine apart: only the runtime check
  const namesInstalled =
    (stored === null || sameMachine) && installed !== undefined && gen === b?.generation;
  if (
    namesInstalled &&
    hello.runtimeIdentity &&
    !sameRuntime(hello.runtimeIdentity, installed.runtimeIdentity)
  )
    return refuse(
      "local.identity_mismatch",
      "The machine's runtime identity differs from the one its instance was bound under",
    );

  let epoch: number;
  let applied: ReturnType<typeof applyOwnerReport>;
  if (sameMachine) {
    epoch = stored.machineEpoch;
    applied = applyOwnerReport(stored.ownerReport, hello.ownerCeiling, "hello", now);
    if (applied.outcome === "stale")
      return refuse(
        "local.stale_owner_report",
        "The machine's owner report is older than the one recorded; restart capybara-device or sign in again",
      );
    if (applied.outcome === "conflict")
      return refuse(
        "local.owner_report_conflict",
        "The machine's owner report conflicts with the one recorded under the same sequence; sign in again",
      );
  } else {
    // a fresh connection record: the first machine, or another one replacing it
    epoch = stored ? stored.machineEpoch + 1 : 0;
    applied = {
      outcome: "recorded",
      next: { report: hello.ownerCeiling, observedAt: now, via: "hello" },
    };
  }

  const connection: Connection = {
    deviceId,
    orgId: conn.orgId,
    machineId: conn.machineId,
    connectionId: conn.connectionId,
    machineEpoch: epoch,
    mode: hello.mode,
    roots: { workspace: hello.roots.workspace, skills: hello.roots.skills, tmp: hello.roots.tmp },
    home: hello.home ?? null,
    sessionIsolation: hello.sessionIsolation,
    features: [...(hello.features ?? [])],
    permissionSupport: hello.permissionSupport,
    ownerReport: applied.next ?? stored?.ownerReport ?? null,
    // a hello restarts what the machine said: an unreadable summary shows none
    sharedProjectRoots: sharedRootsOf(hello.policy, []),
    instanceGeneration: gen,
    runtimeIdentity: hello.runtimeIdentity ?? null,
  };

  let binding: Binding | undefined;
  if (b && installed) {
    if (namesInstalled && hello.runtimeIdentity) {
      const { unattested: _attested, ...kept } = b;
      binding = {
        ...kept,
        installed: { ...installed, permissionSupport: hello.permissionSupport },
      };
    } else if (!b.unattested) {
      binding = { ...b, unattested: true };
    }
  }
  return { result: applied.outcome, connection, ...(binding && { binding }) };
}

/** A connection and its organization, authenticated by the kernel. */
const validConnection = (conn: unknown): conn is DialInConnectionInfo => {
  const c = conn as Partial<DialInConnectionInfo> | null | undefined;
  return (
    typeof c?.orgId === "string" &&
    c.orgId.length > 0 &&
    typeof c.machineId === "string" &&
    c.machineId.length > 0 &&
    typeof c.connectionId === "string" &&
    c.connectionId.length > 0
  );
};

/** A host service event as a machine relays it (`{ op: "service.event", name, seq, body }`). */
export interface ServiceEventFrame {
  /** The service id, `<extension>.<service>`. */
  name: string;
  /** The machine's numbering: from 1, rising by 1 per device and service. */
  seq: number;
  body: Uint8Array;
}

/** The longest base64 text of an event body ({@link DEVICE_SERVICE_EVENT_MAX_BODY} bytes). */
const MAX_EVENT_BODY_B64 = Math.ceil(DEVICE_SERVICE_EVENT_MAX_BODY / 3) * 4;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Strictly parses a machine's `service.event` body (the machine is not trusted): exactly `op`,
 * `name` (a service id), `seq` (a positive safe integer) and `body` (standard padded base64 of at
 * most {@link DEVICE_SERVICE_EVENT_MAX_BODY} bytes). Throws a `TypeError` naming what is wrong.
 */
export function parseServiceEventFrame(frame: unknown): ServiceEventFrame {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame))
    throw new TypeError("a service event must be an object");
  const f = frame as Record<string, unknown>;
  const extra = Object.keys(f).filter((k) => !["op", "name", "seq", "body"].includes(k));
  if (extra.length > 0)
    throw new TypeError(`a service event has unknown keys: ${extra.join(", ")}`);
  if (f.op !== "service.event")
    throw new TypeError('a service event\'s op must be "service.event"');
  if (typeof f.name !== "string" || !DEVICE_SERVICE_ID_RE.test(f.name))
    throw new TypeError("a service event's name must be a service id <extension>.<service>");
  if (typeof f.seq !== "number" || !Number.isSafeInteger(f.seq) || f.seq < 1)
    throw new TypeError("a service event's seq must be a positive safe integer");
  if (typeof f.body !== "string" || f.body.length > MAX_EVENT_BODY_B64 || !BASE64.test(f.body))
    throw new TypeError(
      `a service event's body must be standard base64 of at most ${DEVICE_SERVICE_EVENT_MAX_BODY} bytes`,
    );
  const body = new Uint8Array(Buffer.from(f.body, "base64"));
  if (body.byteLength > DEVICE_SERVICE_EVENT_MAX_BODY)
    throw new TypeError(
      `a service event's body must be at most ${DEVICE_SERVICE_EVENT_MAX_BODY} bytes`,
    );
  return { name: f.name, seq: f.seq, body };
}

/** Whether `conn` is the connection whose hello the stored record holds. */
const isRecorded = (c: Connection, conn: DialInConnectionInfo | undefined): boolean =>
  c.machineId === conn?.machineId && c.connectionId === conn?.connectionId;

/**
 * The provider's dial-in handler for `capybara-device/6`. The machine is not trusted: every hello
 * and event body is parsed strictly (`parseDeviceFrame`, {@link parseServiceEventFrame}) and
 * checked against the stored binding before anything is stored. When the device's report revision
 * moved, the kernel is told (`ctx.devices.reportChanged`) after the write committed; it reads the
 * report and the permission support from the stored rows (no machine round trip: the connection
 * is not ready yet during a hello). A host service event goes to `ctx.devices.serviceEvent` and is
 * acknowledged to the machine (`ctx.dialIn`) only once the kernel stored it.
 */
export function createDialInHandler(
  ctx: {
    devices: Pick<DevicesCtx, "reportChanged" | "serviceEvent">;
    dialIn: Pick<DialInChannel, "request">;
    log: ExtensionContext["log"];
    /** The plugin instance's lifecycle signal (`ctx.signal`): ends an ack in flight on revoke. */
    signal?: AbortSignal;
  },
  store: DeviceLocalStore,
  now: () => string = () => new Date().toISOString(),
): DialInHandler {
  /** Tells the kernel; a failure is logged (the next hello or change tells it again). */
  const tell = async (deviceId: string) => {
    try {
      await ctx.devices.reportChanged(deviceId);
    } catch (e) {
      ctx.log.warn("could not tell the kernel the device report changed", {
        deviceId,
        error: errMsg(e),
      });
    }
  };

  /**
   * Runs `fn` under the device's lock; tells the kernel once when the report moved: its revision,
   * or only the shown shared project directories (then the revision stays, so the kernel stores
   * the new report without moving the device authority epoch).
   */
  const change = async <T>(
    deviceId: string,
    fn: (s: DeviceState) => DeviceChange<T> | HelloRefusal,
  ): Promise<T | HelloRefusal> => {
    let moved = false;
    const out = await store.change<T | HelloRefusal>(deviceId, (s) => {
      const c = fn(s);
      if ("ok" in c) return { result: c };
      moved = reportMoved(s, {
        connection: c.connection ?? s.connection,
        binding: c.binding ?? s.binding,
      });
      return c;
    });
    if (moved) await tell(deviceId);
    return out;
  };

  /**
   * A host service event: stored by the kernel (`ctx.devices.serviceEvent`), then acknowledged to
   * the machine (`service.event.ack`), which drops it only then. A malformed event, one of any
   * connection but the recorded one, and one the kernel did not store (a rejection) are never
   * acknowledged: the machine keeps the event and resends it. A failed ack is only logged: the
   * kernel stores each seq once, so the resend it causes is harmless.
   */
  const relayServiceEvent = async (
    deviceId: string,
    frame: unknown,
    conn: DialInConnectionInfo,
  ): Promise<void> => {
    let event: ServiceEventFrame;
    try {
      event = parseServiceEventFrame(frame);
    } catch (e) {
      ctx.log.warn("dropped an invalid service event from a machine", {
        deviceId,
        error: errMsg(e),
      });
      return;
    }
    const { connection } = await store.state(deviceId);
    if (!connection || !isRecorded(connection, conn)) return;
    const { name, seq, body } = event;
    try {
      await ctx.devices.serviceEvent({ deviceId, service: name, seq, body });
    } catch (e) {
      ctx.log.warn("the kernel did not store a host service event; the machine resends it", {
        deviceId,
        service: name,
        seq,
        error: errMsg(e),
      });
      return;
    }
    try {
      await serviceCall(
        ctx.dialIn,
        deviceId,
        { op: "service.event.ack", name, seq },
        // the channel bounds the wait by the deadline; only the instance's revoke cuts it short
        { deadlineMs: OP_DEADLINE_MS, signal: ctx.signal ?? new AbortController().signal },
      );
    } catch (e) {
      ctx.log.warn("could not acknowledge a stored host service event; the machine resends it", {
        deviceId,
        service: name,
        seq,
        error: errMsg(e),
      });
    }
  };

  const logRefusal = (deviceId: string, refusal: HelloRefusal) => {
    ctx.log.info("refused a machine's hello", { deviceId, code: refusal.code });
    return refusal;
  };

  return {
    async onHello(deviceId, body, signal, conn) {
      signal.throwIfAborted();
      if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId))
        return refuse("local.invalid_hello", "The device id is not one this provider serves");
      if (!validConnection(conn))
        return refuse(
          "local.invalid_hello",
          "The connection has no authenticated organization or machine information",
        );
      if (typeof body === "object" && body !== null && "orgId" in body && body.orgId !== conn.orgId)
        return logRefusal(deviceId, organizationMismatch());
      let hello: DeviceHello;
      try {
        hello = parseDeviceFrame(body, "hello");
      } catch (e) {
        return refuse("local.invalid_hello", `Invalid hello: ${errMsg(e)}`);
      }
      const out = await change(deviceId, (s) => decideHello(s, deviceId, hello, conn, now())).catch(
        (error: unknown) => {
          if (error instanceof ConnectionOrganizationMismatch) return organizationMismatch();
          throw error;
        },
      );
      if (typeof out === "object" && out !== null && "ok" in out) return logRefusal(deviceId, out);
      return { ok: true };
    },

    /**
     * A `policy` event: the owner changed the machine's ceiling or policy while connected. The
     * ceiling is recorded through the owner-report rule (stale ignored, conflicting blocks); the
     * summary's shared project directories are taken only with a current ceiling (recorded or the
     * same again; an unreadable summary keeps them), never from a stale or conflicting event. An
     * invalid body is logged and dropped (the kernel keeps the connection; the machine's own
     * enforcement stands), and so is a frame of any connection other than the one whose hello was
     * recorded last.
     */
    async onFrame(deviceId, frame, conn) {
      if ((frame as { op?: unknown } | null)?.op === "service.event")
        return await relayServiceEvent(deviceId, frame, conn);
      let event: ReturnType<typeof parseDeviceFrame<"event">>;
      try {
        event = parseDeviceFrame(frame, "event");
      } catch (e) {
        ctx.log.warn("dropped an invalid frame from a machine", { deviceId, error: errMsg(e) });
        return;
      }
      await change(deviceId, (s) => {
        if (!s.connection || !isRecorded(s.connection, conn)) return { result: "none" };
        const applied = applyOwnerReport(
          s.connection.ownerReport,
          event.ownerCeiling,
          "policy",
          now(),
        );
        if (applied.outcome === "conflict")
          ctx.log.warn("a machine's owner report conflicts with the recorded one", { deviceId });
        const current = applied.outcome === "recorded" || applied.outcome === "same";
        const sharedProjectRoots = current
          ? sharedRootsOf(event.policy, s.connection.sharedProjectRoots)
          : s.connection.sharedProjectRoots;
        return applied.next
          ? {
              result: applied.outcome,
              connection: { ...s.connection, ownerReport: applied.next, sharedProjectRoots },
            }
          : { result: applied.outcome };
      });
    },

    /**
     * A revoked machine: when it is the recorded one, the epoch moves on, so what was approved
     * against it no longer stands (a close of an older machine changes nothing). `replaced` names
     * the closing connection's machine, which is the recorded one both when the same machine took
     * the device over with a newer connection and when the device signed in from another machine:
     * the close changes nothing, and the next hello tells the two apart by its machine id (another
     * machine moves the epoch, {@link decideHello}). A deleted device's rows go with its file
     * system (`destroyFileSystem`).
     */
    onClose(deviceId, reason, conn) {
      if (reason !== "revoked") return;
      // the kernel awaits a returned promise only to log its failure; it never throws here
      return change(deviceId, (s) =>
        s.connection && s.connection.machineId === conn?.machineId
          ? {
              result: undefined,
              connection: { ...s.connection, machineEpoch: s.connection.machineEpoch + 1 },
            }
          : { result: undefined },
      ).then(
        () => undefined,
        (e: unknown) =>
          ctx.log.warn("could not record a revoked machine", { deviceId, error: errMsg(e) }),
      );
    },
  };
}
