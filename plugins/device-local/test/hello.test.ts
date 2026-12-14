import { DEVICE_SERVICE_EVENT_MAX_BODY, type MachineConsent } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createDeviceLocalProvider, createDialInHandler, revisionOf } from "../src/index.js";
import { consentOf, fakeDialIn, fakeLog, memoryStore, ROOTS, signal } from "./fakes.js";

const DEVICE = "dev-1";
const ORG = "org-1";
const hello = (over: Record<string, unknown> = {}) => ({
  roots: ROOTS,
  sessionIsolation: false,
  features: ["networkReport", "projects"],
  home: "/home/me",
  consent: consentOf(),
  ...over,
});

/** A `consent` event: the owner changed the consent on the machine while connected. */
const consentEvent = (consent: MachineConsent) => ({ type: "consent", consent });

function setup() {
  const { store, rows, connections } = memoryStore();
  const changed: string[] = [];
  const { log, infos, warnings } = fakeLog();
  type ServiceEvent = { deviceId: string; service: string; seq: number; body: Uint8Array };
  const events: ServiceEvent[] = [];
  const devices = {
    async reportChanged(id: string) {
      changed.push(id);
    },
    /** What the kernel does with a reported service event (default: stores it). */
    serviceEvent: async (e: ServiceEvent) => {
      events.push(e);
    },
  };
  const dial = fakeDialIn();
  const lifecycle = new AbortController();
  const handler = createDialInHandler(
    {
      devices: {
        reportChanged: (id) => devices.reportChanged(id),
        serviceEvent: (e) => devices.serviceEvent(e),
      },
      dialIn: dial.channel,
      log,
      signal: lifecycle.signal,
    },
    store,
  );
  const install = async (generation: string) => {
    rows.set(DEVICE, { deviceId: DEVICE, generation, status: "active" });
  };
  const revision = async () => {
    const s = await store.state(DEVICE);
    return revisionOf(s.connection, s.binding);
  };
  /** The connection hellos, frames and closes arrive on (the kernel's machine and connection). */
  const conn = { orgId: ORG, machineId: "machine-1", connectionId: "connection-1" };
  const say = (body: unknown) => handler.onHello(DEVICE, body, signal(), { ...conn });
  const frame = (body: unknown) => handler.onFrame?.(DEVICE, body, { ...conn });
  const close = (reason: "offline" | "replaced" | "revoked" | "deleted") =>
    handler.onClose?.(DEVICE, reason, { ...conn });
  return {
    store,
    rows,
    connections,
    changed,
    warnings,
    devices,
    events,
    dial,
    lifecycle,
    infos,
    handler,
    install,

    revision,

    say,
    frame,
    close,
    conn,
  };
}

describe("hello validation", () => {
  it("a hello that does not parse strictly is refused with local.invalid_hello and nothing is stored", async () => {
    const s = setup();
    const bodies: unknown[] = [
      null,
      "hello",
      [],
      { ...hello(), extra: true },
      hello({ keys: [] }),
      hello({ keysRevision: { epoch: "enrollment", revision: 1, extra: true } }),
      // protocol 6 fields are unknown keys now
      { ...hello(), mode: "os" },
      { ...hello(), ownerCeiling: { version: 3, sequence: 1 } },
      { ...hello(), consent: undefined },
      { ...hello(), consent: { ...consentOf(), outsideSandbox: "always" } },
      { ...hello(), roots: { ...ROOTS, workspace: "relative" } },
      hello({
        instanceGeneration: null,
        permissionSupport: {},
        keysRevision: { epoch: "enrollment", revision: 1 },
      }),
      hello({ consent: { ...consentOf(), services: [] } }),
    ];
    for (const body of bodies) {
      const r = await s.say(body);
      expect(r, JSON.stringify(body)?.slice(0, 120)).toMatchObject({
        ok: false,
        code: "local.invalid_hello",
      });
      if (!r.ok) expect(r.message.length).toBeLessThanOrEqual(200);
    }
    expect(s.connections.size).toBe(0);
    expect(s.changed).toEqual([]);
  });

  it("a malformed home directory is dropped, never stored", async () => {
    const s = setup();
    for (const home of [`/${"a".repeat(5000)}`, "relative/home", 42]) {
      expect(await s.say(hello({ home }))).toEqual({ ok: true });
      expect(s.connections.get(DEVICE)?.home).toBeNull();
    }
  });

  it("refuses a hello that claims another organization", async () => {
    const s = setup();
    const refused = await s.say({ ...hello(), orgId: "org-2" });
    expect(refused).toMatchObject({ ok: false, code: "local.organization_mismatch" });
    expect(s.infos).toContainEqual({
      msg: "refused a machine's hello",
      fields: { deviceId: DEVICE, code: "local.organization_mismatch" },
    });
    expect(s.connections.size).toBe(0);
  });

  it("refuses to replace a connection recorded in another organization", async () => {
    const s = setup();
    expect(await s.say(hello())).toEqual({ ok: true });
    const stored = s.connections.get(DEVICE);
    expect(stored?.orgId).toBe(ORG);
    const refused = await s.handler.onHello(DEVICE, hello(), signal(), {
      ...s.conn,
      orgId: "org-2",
      machineId: "foreign-machine",
    });
    expect(refused).toMatchObject({ ok: false, code: "local.organization_mismatch" });
    expect(s.connections.get(DEVICE)).toEqual(stored);
  });

  it("a device id that is not one of the kernel's is refused", async () => {
    const s = setup();
    const r = await s.handler.onHello("../etc", hello(), signal(), s.conn);
    expect(r).toMatchObject({ ok: false, code: "local.invalid_hello" });
    expect(s.connections.size).toBe(0);
  });

  it("a hello the kernel names no machine or connection for is refused", async () => {
    const s = setup();
    for (const conn of [undefined, { machineId: "", connectionId: "c" }, { machineId: "m" }]) {
      const r = await s.handler.onHello(DEVICE, hello(), signal(), conn as never);
      expect(r).toMatchObject({ ok: false, code: "local.invalid_hello" });
    }
    expect(s.connections.size).toBe(0);
  });

  it("a first hello is stored and tells the kernel the report changed", async () => {
    const s = setup();
    expect(await s.say(hello())).toEqual({ ok: true });
    expect(s.changed).toEqual([DEVICE]);
    expect(s.connections.get(DEVICE)).toMatchObject({
      roots: ROOTS,
      home: "/home/me",
      features: ["networkReport", "projects"],

      machineId: "machine-1",
      connectionId: "connection-1",
      machineEpoch: 0,
      consent: consentOf(),
    });
  });

  it("keeps hostServices in the stored hello features", async () => {
    const s = setup();
    const features = ["networkReport", "projects", "hostServices"];
    expect(await s.say(hello({ features }))).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)?.features).toEqual(features);
  });

  it("the same hello twice does not call reportChanged the second time", async () => {
    const s = setup();

    expect(await s.say(hello())).toEqual({ ok: true });
    const revision = await s.revision();
    expect(await s.say(hello())).toEqual({ ok: true });
    expect(s.changed).toEqual([DEVICE]);
    expect(await s.revision()).toBe(revision);
  });
});

describe("consent events", () => {
  it("an older consent revision than the stored one is ignored", async () => {
    const s = setup();

    await s.say(hello({ consent: consentOf({ revision: 3, outsideSandbox: false }) }));
    await s.frame(consentEvent(consentOf({ revision: 2, outsideSandbox: true })));
    expect(s.connections.get(DEVICE)?.consent?.outsideSandbox).toBe(false);
    // the same revision with other contents is no newer consent either
    await s.frame(consentEvent(consentOf({ revision: 3, outsideSandbox: true })));
    expect(s.connections.get(DEVICE)?.consent?.outsideSandbox).toBe(false);
    expect(s.changed).toEqual([DEVICE]);
  });

  it("a consent from another consent file is newer whatever its revision", async () => {
    const s = setup();

    await s.say(hello({ consent: consentOf({ epoch: "a", revision: 9 }) }));
    // the owner deleted the consent file: the machine starts a new epoch, counting from 1 again
    const fresh = consentOf({ epoch: "b", revision: 1, outsideSandbox: false });
    await s.frame(consentEvent(fresh));
    expect(s.connections.get(DEVICE)?.consent).toEqual(fresh);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
  });

  it("an invalid frame is dropped with a warning and changes nothing", async () => {
    const s = setup();
    await s.say(hello());
    for (const frame of [
      null,
      { type: "keys" },
      { type: "signature.refused" },
      // the protocol 6 policy event is not read
      { type: "policy", policy: { allowedDomains: [] }, ownerCeiling: { sequence: 1 } },
      { type: "consent", consent: { ...consentOf(), revision: -1 } },
      { ...consentEvent(consentOf()), extra: 1 },
    ])
      await s.frame(frame);
    expect(s.warnings).toHaveLength(6);
    expect(s.changed).toEqual([DEVICE]);
  });
});

describe("host service events", () => {
  const BODY = new Uint8Array([1, 2, 3, 250]);
  const event = (over: Record<string, unknown> = {}) => ({
    op: "service.event",
    name: "agents.claude",
    seq: 1,
    body: Buffer.from(BODY).toString("base64"),
    ...over,
  });
  const acks = (s: ReturnType<typeof setup>) => s.dial.sent.map((r) => r.body);

  it("relays a service event and acks after it is stored", async () => {
    const s = setup();
    await s.say(hello());
    let store!: () => void;
    const stored = new Promise<void>((resolve) => {
      store = resolve;
    });
    let called = false;
    s.devices.serviceEvent = async (e) => {
      called = true;
      await stored;
      s.events.push(e);
    };
    const relayed = s.frame(event({ seq: 7 }));
    while (!called) await new Promise((resolve) => setImmediate(resolve));
    // not acked while the kernel has not stored it
    expect(acks(s)).toEqual([]);
    store();
    await relayed;
    expect(s.events).toEqual([{ deviceId: DEVICE, service: "agents.claude", seq: 7, body: BODY }]);
    expect(acks(s)).toEqual([{ op: "service.event.ack", name: "agents.claude", seq: 7 }]);
    // the ack ends with the plugin instance (its lifecycle signal), bounded by the op deadline
    expect(s.dial.sent[0]?.signal).toBe(s.lifecycle.signal);
    expect(s.warnings).toEqual([]);
    // a service event is no consent report: nothing about the device changed
    expect(s.changed).toEqual([DEVICE]);
  });

  it("pins a delayed event receipt to its authenticated source", async () => {
    const s = setup();
    await s.say(hello());
    s.devices.serviceEvent = async () => {
      s.conn.connectionId = "replacement";
      await s.say(hello());
    };
    await s.frame(event());
    expect(s.dial.sent[0]?.expectedConnectionId).toBe("connection-1");
  });
  it("never acknowledges a kernel-only network access event", async () => {
    const s = setup();
    await s.say(hello());
    await s.frame({
      type: "service.network.access",
      service: "browser.browser",
      epoch: "epoch-1",
      revision: 1,
      scopeId: "01900000-0000-7000-8000-000000000001",
      hostIndex: 0,
      operationId: "01900000-0000-7000-8000-000000000002",
    });
    expect(s.dial.sent).toEqual([]);
    expect(s.events).toEqual([]);
    expect(s.changed).toEqual([DEVICE]);
  });
  it("logs a malformed service event acknowledgement", async () => {
    const s = setup();
    await s.say(hello());
    s.dial.state.answer = () => ({ ok: true, result: false });
    await s.frame(event());
    expect(s.warnings).toHaveLength(1);
  });

  it("does not ack when serviceEvent rejects", async () => {
    const s = setup();
    await s.say(hello());
    s.devices.serviceEvent = async () => {
      throw new Error("database down");
    };
    await s.frame(event());
    expect(acks(s)).toEqual([]);
    expect(s.warnings).toHaveLength(1);
  });

  it("an ack the machine does not take is logged; the event stays stored", async () => {
    const s = setup();
    await s.say(hello());
    s.dial.state.answer = () => {
      throw new Error("socket closed");
    };
    await s.frame(event());
    expect(s.events).toHaveLength(1);
    expect(acks(s)).toHaveLength(1);
    expect(s.warnings).toHaveLength(1);
  });

  it("drops a malformed service event with a warning: nothing is stored or acked", async () => {
    const s = setup();
    await s.say(hello());
    const malformed = [
      event({ name: "claude" }),
      event({ name: 7 }),
      event({ seq: 0 }),
      event({ seq: 1.5 }),
      event({ seq: "1" }),
      event({ body: "not base64!" }),
      event({ body: "AQID====" }),
      event({ body: 3 }),
      event({ extra: true }),
      event({ body: Buffer.alloc(DEVICE_SERVICE_EVENT_MAX_BODY + 1).toString("base64") }),
    ];
    for (const frame of malformed) await s.frame(frame);
    expect(s.events).toEqual([]);
    expect(acks(s)).toEqual([]);
    expect(s.warnings).toHaveLength(malformed.length);
  });

  it("drops a service event from any connection but the recorded one", async () => {
    const s = setup();
    await s.frame(event());
    await s.say(hello());
    await s.handler.onFrame?.(DEVICE, event(), {
      orgId: ORG,
      machineId: "machine-1",
      connectionId: "old",
    });
    expect(s.events).toEqual([]);
    expect(acks(s)).toEqual([]);
  });
});

describe("machine replacement", () => {
  it("a hello from another machine gets a fresh record and moves the epoch, whatever its consent revision", async () => {
    for (const revision of [1, 9]) {
      const s = setup();

      await s.say(hello({ consent: consentOf({ revision: 7 }) }));
      await s.install("100");
      const before = await s.revision();
      // `capybara-device login` again, on this computer or another: a new machine id
      s.conn.machineId = "machine-2";
      s.conn.connectionId = "connection-2";
      const fresh = consentOf({ revision, outsideSandbox: false });
      expect(await s.say(hello({ consent: fresh }))).toEqual({ ok: true });
      expect(s.connections.get(DEVICE)).toMatchObject({
        machineId: "machine-2",
        connectionId: "connection-2",
        machineEpoch: 1,
        consent: fresh,
      });
      // the old credential's generation is gone
      expect(s.rows.get(DEVICE)?.status).toBe("retired");
      expect(await s.revision()).not.toBe(before);
      expect(s.changed.at(-1)).toBe(DEVICE);
    }
  });

  it("replaced: a takeover by the same machine keeps the revision, another machine's hello moves it", async () => {
    const s = setup();

    await s.say(hello());
    const revision = await s.revision();
    // the same machine reconnects: the old connection closes as replaced, the new one says hello
    await s.close("replaced");
    s.conn.connectionId = "connection-2";
    expect(await s.say(hello())).toEqual({ ok: true });
    expect(await s.revision()).toBe(revision);
    expect(s.connections.get(DEVICE)).toMatchObject({
      machineEpoch: 0,
      connectionId: "connection-2",
    });
    expect(s.changed).toEqual([DEVICE]);
    // the device signs in from another machine: the close names the old machine, then the new hello
    await s.close("replaced");
    expect(await s.revision()).toBe(revision);
    s.conn.machineId = "machine-2";
    s.conn.connectionId = "connection-3";
    expect(await s.say(hello())).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)?.machineEpoch).toBe(1);
    expect(await s.revision()).not.toBe(revision);
  });

  it("revoked moves the revision only for the recorded machine; offline changes nothing", async () => {
    const s = setup();
    await s.say(hello());
    const revision = await s.revision();
    await s.close("offline");
    // a late close of an older machine
    await s.handler.onClose?.(DEVICE, "revoked", {
      orgId: ORG,
      machineId: "machine-0",
      connectionId: "connection-0",
    });
    expect(await s.revision()).toBe(revision);
    expect(s.changed).toEqual([DEVICE]);
    await s.close("revoked");
    expect(await s.revision()).not.toBe(revision);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
  });

  it("a consent event from any connection but the recorded one is dropped", async () => {
    const s = setup();
    await s.say(hello({ consent: consentOf({ revision: 1 }) }));
    const revision = await s.revision();
    const off = consentEvent(consentOf({ revision: 2, outsideSandbox: false }));
    await s.handler.onFrame?.(DEVICE, off, {
      orgId: ORG,
      machineId: "machine-1",
      connectionId: "old",
    });
    await s.handler.onFrame?.(DEVICE, off, {
      orgId: ORG,
      machineId: "machine-0",
      connectionId: "connection-1",
    });
    expect(await s.revision()).toBe(revision);
    await s.frame(off);
    expect(await s.revision()).not.toBe(revision);
  });
});

describe("cleanup", () => {
  it("awaits revocation storage and surfaces a failed commit", async () => {
    const s = setup();
    await s.say(hello());
    let reject!: (error: Error) => void;
    const pending = new Promise<never>((_, fail) => {
      reject = fail;
    });
    s.store.change = () => pending;
    const closing = s.close("revoked");
    reject(new Error("commit failed"));
    await expect(closing).rejects.toThrow("commit failed");
  });
  it("ignores a delayed revoke of an earlier connection of the same machine", async () => {
    const s = setup();
    await s.say(hello());
    await s.handler.onClose?.(DEVICE, "revoked", { ...s.conn, connectionId: "previous" });
    expect(s.changed).toEqual([DEVICE]);
  });
  it("deleting the device forgets its rows", async () => {
    const s = setup();
    await s.say(hello());

    await s.install("100");
    const dial = fakeDialIn();
    const provider = createDeviceLocalProvider(
      { dialIn: dial.channel, log: fakeLog().log },
      s.store,
    );
    await provider.destroyFileSystemByName(`cap-device-${DEVICE}`, signal());
    expect(s.connections.size).toBe(0);
    expect(s.rows.size).toBe(0);
    expect(dial.sent).toEqual([]);
  });
});
