import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_ID_RE,
  type DevicesCtx,
  type DialInChannel,
  type DialInConnectionInfo,
  type DialInHandler,
  type ExtensionContext,
  type MachineConsent,
} from "@capybara-hq/plugin-sdk";
import { type DeviceHello, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { OP_DEADLINE_MS, parseServiceAck, serviceCall } from "./frames.js";
import { reportMoved } from "./report.js";
import {
  type Connection,
  ConnectionOrganizationMismatch,
  type DeviceChange,
  type DeviceLocalStore,
  type DeviceState,
} from "./store.js";

/** A hello refusal: the kernel closes the connection with `code: message` (shown to the owner). */
export interface HelloRefusal {
  ok: false;
  code: "local.invalid_hello" | "local.organization_mismatch";
  message: string;
}

/** The kernel's device ids are UUIDs; anything else is not one of ours. */
const DEVICE_ID = /^[A-Za-z0-9_-]{1,128}$/;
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

function nextMachineEpoch(stored: Connection | null, sameMachine: boolean): number {
  if (!stored) return 0;
  if (sameMachine) return stored.machineEpoch;
  return stored.machineEpoch + 1;
}

export function decideHello(
  s: DeviceState,
  deviceId: string,
  hello: DeviceHello,
  conn: DialInConnectionInfo,
): HelloRefusal | DeviceChange<undefined> {
  const stored = s.connection;
  if (stored && stored.orgId !== conn.orgId) return organizationMismatch();
  if (hello.home !== undefined && hello.home.length > MAX_HOME_CHARS)
    return refuse("local.invalid_hello", "The hello's home directory is too long");
  const sameMachine = stored !== null && stored.machineId === conn.machineId;
  const epoch = nextMachineEpoch(stored, sameMachine);

  const connection: Connection = {
    deviceId,
    orgId: conn.orgId,
    machineId: conn.machineId,
    connectionId: conn.connectionId,
    machineEpoch: epoch,
    roots: { workspace: hello.roots.workspace, skills: hello.roots.skills, tmp: hello.roots.tmp },
    home: hello.home ?? null,
    sessionIsolation: hello.sessionIsolation,
    features: [...(hello.features ?? [])],
    consent: hello.consent,
  };
  const retire =
    !sameMachine ||
    stored.roots.workspace !== hello.roots.workspace ||
    stored.roots.tmp !== hello.roots.tmp ||
    stored.roots.skills !== hello.roots.skills;
  return {
    result: undefined,
    connection,
    ...(retire && s.binding && { binding: { ...s.binding, status: "retired" } }),
  };
}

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

/** Whether two consents are the same report (epoch, revision and switches). */
const sameConsent = (a: MachineConsent, b: MachineConsent): boolean =>
  a.epoch === b.epoch &&
  a.revision === b.revision &&
  a.outsideSandbox === b.outsideSandbox &&
  a.hostServices === b.hostServices;

const isRecorded = (c: Connection, conn: DialInConnectionInfo | undefined): boolean =>
  c.orgId === conn?.orgId &&
  c.machineId === conn.machineId &&
  c.connectionId === conn?.connectionId;

interface DialInDeps {
  devices: Pick<DevicesCtx, "reportChanged" | "serviceEvent">;
  dialIn: Pick<DialInChannel, "request">;
  log: ExtensionContext["log"];
  /** The plugin instance's lifecycle signal (`ctx.signal`): ends an ack in flight on revoke. */
  signal?: AbortSignal;
}

type ChangeRunner = <T>(
  deviceId: string,
  fn: (s: DeviceState) => DeviceChange<T> | HelloRefusal,
) => Promise<T | HelloRefusal>;

/**
 * A host service event: stored by the kernel (`ctx.devices.serviceEvent`), then acknowledged to
 * the machine (`service.event.ack`), which drops it only then. A malformed event, one of any
 * connection but the recorded one, and one the kernel did not store (a rejection) are never
 * acknowledged: the machine keeps the event and resends it. A failed ack is only logged: the
 * kernel stores each seq once, so the resend it causes is harmless.
 */
async function relayServiceEvent(
  ctx: DialInDeps,
  store: DeviceLocalStore,
  deviceId: string,
  frame: unknown,
  conn: DialInConnectionInfo,
): Promise<void> {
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
  const expectedConnectionId = connection.connectionId;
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
      {
        expectedConnectionId,
        deadlineMs: OP_DEADLINE_MS,
        signal: ctx.signal ?? new AbortController().signal,
      },
      parseServiceAck,
    );
  } catch (e) {
    ctx.log.warn("could not acknowledge a stored host service event; the machine resends it", {
      deviceId,
      service: name,
      seq,
      error: errMsg(e),
    });
  }
}

async function handleHello(
  ctx: DialInDeps,
  change: ChangeRunner,
  deviceId: string,
  body: unknown,
  signal: AbortSignal,
  conn: DialInConnectionInfo | undefined,
): Promise<{ ok: true } | HelloRefusal> {
  const logRefusal = (refusal: HelloRefusal) => {
    ctx.log.info("refused a machine's hello", { deviceId, code: refusal.code });
    return refusal;
  };
  signal.throwIfAborted();
  if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId))
    return refuse("local.invalid_hello", "The device id is not one this provider serves");
  if (!validConnection(conn))
    return refuse(
      "local.invalid_hello",
      "The connection has no authenticated organization or machine information",
    );
  if (typeof body === "object" && body !== null && "orgId" in body && body.orgId !== conn.orgId)
    return logRefusal(organizationMismatch());
  let hello: DeviceHello;
  try {
    hello = parseDeviceFrame(body, "hello");
  } catch (e) {
    return refuse("local.invalid_hello", `Invalid hello: ${errMsg(e)}`);
  }
  const out = await change(deviceId, (s) => decideHello(s, deviceId, hello, conn)).catch(
    (error: unknown) => {
      if (error instanceof ConnectionOrganizationMismatch) return organizationMismatch();
      throw error;
    },
  );
  if (typeof out === "object" && out !== null && "ok" in out) return logRefusal(out);
  return { ok: true };
}

function applyConsentUpdate(
  s: DeviceState,
  conn: DialInConnectionInfo,
  deviceId: string,
  consent: MachineConsent,
  log: ExtensionContext["log"],
): DeviceChange<undefined> {
  if (!s.connection || !isRecorded(s.connection, conn)) return { result: undefined };
  const stored = s.connection.consent;
  // newer: another consent file (its epoch: the machine's counting restarted), or a higher
  // revision of the same one
  const newer = consent.epoch !== stored.epoch || consent.revision > stored.revision;
  if (!newer) {
    if (!sameConsent(consent, stored)) {
      log.warn("dropped a machine's consent that is no newer than the recorded one", {
        deviceId,
        revision: consent.revision,
      });
    }
    return { result: undefined };
  }
  return { result: undefined, connection: { ...s.connection, consent } };
}

async function handleFrame(
  ctx: DialInDeps,
  store: DeviceLocalStore,
  change: ChangeRunner,
  deviceId: string,
  frame: unknown,
  conn: DialInConnectionInfo,
): Promise<void> {
  if ((frame as { op?: unknown } | null)?.op === "service.event") {
    await relayServiceEvent(ctx, store, deviceId, frame, conn);
    return;
  }
  let event: ReturnType<typeof parseDeviceFrame<"event">>;
  try {
    event = parseDeviceFrame(frame, "event");
  } catch (e) {
    ctx.log.warn("dropped an invalid frame from a machine", { deviceId, error: errMsg(e) });
    return;
  }
  // Network access events and their receipts belong to the gateway.
  if (event.type !== "consent") return;
  await change(deviceId, (s) => applyConsentUpdate(s, conn, deviceId, event.consent, ctx.log));
}

/** Commit the authenticated hello before notifying the kernel. Acknowledge service events
 * only after the kernel stores them. */
export function createDialInHandler(ctx: DialInDeps, store: DeviceLocalStore): DialInHandler {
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

  /** Runs `fn` under the device's lock; tells the kernel once when the report revision moved. */
  const change: ChangeRunner = async <T>(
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

  return {
    onHello: (deviceId, body, signal, conn) =>
      handleHello(ctx, change, deviceId, body, signal, conn),

    /**
     * A `consent` event: the owner changed the consent on the machine while connected. It is
     * stored when it comes from another consent file (`epoch`) or its revision is higher than the
     * stored one (the machine raises it with every change), and the kernel is told
     * (`ctx.devices.reportChanged`): the consent is part of the report revision. A lower revision
     * of the same file, or the same one with other answers, is no newer consent and is dropped. An invalid body is logged and dropped (the kernel keeps the connection; the
     * machine's own enforcement stands), and so is a frame of any connection other than the one
     * whose hello was recorded last.
     */
    onFrame: (deviceId, frame, conn) => handleFrame(ctx, store, change, deviceId, frame, conn),

    /**
     * A revoked machine: when it is the recorded one, the epoch moves on, so what was approved
     * against it no longer stands (a close of an older machine changes nothing). `replaced` names
     * the closing connection's machine, which is the recorded one both when the same machine took
     * the device over with a newer connection and when the device signed in from another machine:
     * the close changes nothing, and the next hello tells the two apart by its machine id (another
     * machine moves the epoch, {@link decideHello}). A deleted device's rows go with its file
     * system (`destroyFileSystem`).
     */
    async onClose(deviceId, reason, conn) {
      if (reason !== "revoked") return;
      await change(deviceId, (s) =>
        s.connection && isRecorded(s.connection, conn)
          ? {
              result: undefined,
              connection: { ...s.connection, machineEpoch: s.connection.machineEpoch + 1 },
              ...(s.binding && { binding: { ...s.binding, status: "retired" } }),
            }
          : { result: undefined },
      );
    },
  };
}
