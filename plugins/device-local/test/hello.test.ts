import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  isSandboxGoneError,
  type MachineConsent,
  type SandboxPermissionSupport,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  createDeviceLocalProvider,
  createDialInHandler,
  type LocalDeviceHandle,
  reportFor,
  revisionOf,
  supportFor,
  viaOf,
} from "../src/index.js";
import {
  consentOf,
  fakeDialIn,
  fakeLog,
  LIMITS,
  memoryStore,
  ROOTS,
  rejection,
  SUPPORT,
  scopeOf,
  signal,
} from "./fakes.js";

const DEVICE = "dev-1";
const ORG = "org-1";
const HASH = (c: string) => c.repeat(64);
const RUNTIME = { runtimeHash: HASH("a"), helperHash: HASH("b"), imageFingerprint: HASH("c") };
const OUTSIDE: SandboxPermissionSupport = { ...SUPPORT, outsideSandbox: true };

const UNBOUND_SUPPORT: SandboxPermissionSupport = {
  version: 2,
  boundary: "operation",
  restricted: null,
  network: { openPublic: false, allowlist: false, perOperationHosts: false },
  outsideSandbox: false,
  background: false,
  unavailableReason: "The instance is not bound yet",
};

/** A hello body of a program bound to `generation` (null: unbound). */
function hello(
  generation: string | null,
  over: { consent?: MachineConsent; runtime?: Partial<typeof RUNTIME> } & Record<
    string,
    unknown
  > = {},
) {
  const { consent = consentOf(), runtime, ...rest } = over;
  return {
    keysRevision: { epoch: "enrollment", revision: 1 },
    roots: ROOTS,
    sessionIsolation: false,
    features: ["networkReport", "projects"],
    home: "/home/me",
    permissionSupport: generation === null ? UNBOUND_SUPPORT : OUTSIDE,
    consent,
    instanceGeneration: generation,
    ...(generation !== null && {
      runtimeIdentity: { ...RUNTIME, ...runtime, instanceGeneration: generation },
    }),
    ...rest,
  };
}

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
  /** Commits and installs `generation` as a create's binding answer would. */
  const install = async (
    generation: string,
    over: { runtime?: Partial<typeof RUNTIME>; support?: SandboxPermissionSupport } = {},
  ) => {
    const previous = (await store.binding(DEVICE))?.generation ?? null;
    const bindingId = `binding-${generation}`;
    expect(
      await store.commitBinding(
        {
          deviceId: DEVICE,
          instanceId: DEVICE,
          generation,
          bindingId,
          previousGeneration: previous,
          status: "awaiting-device",
        },
        previous,
      ),
    ).toBe(true);
    expect(
      await store.installBinding(
        DEVICE,
        generation,
        bindingId,
        {
          runtimeIdentity: { ...RUNTIME, ...over.runtime, instanceGeneration: generation },
          permissionSupport: over.support ?? OUTSIDE,
        },
        viaOf((await store.state(DEVICE)).connection),
      ),
    ).toBe(true);
  };
  const handle = (generation: string): LocalDeviceHandle => ({
    id: DEVICE,
    roots: ROOTS,
    limits: LIMITS,
    generation,
  });
  const revision = async () => {
    const s = await store.state(DEVICE);
    return revisionOf(s.connection, s.binding);
  };
  /**
   * Whether an operation on `generation`'s handle is gone (`SandboxGoneError`) before anything
   * reaches the machine: the kernel then recreates the instance.
   */
  const operationGone = async (generation: string) => {
    const dial = fakeDialIn();
    const provider = createDeviceLocalProvider({ dialIn: dial.channel, log }, store);
    const e = await rejection(
      provider.operation?.(handle(generation), scopeOf({}, DEVICE), signal()) ?? Promise.resolve(),
    );
    expect(dial.sent).toEqual([]);
    return isSandboxGoneError(e);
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
    handle,
    revision,
    operationGone,
    say,
    frame,
    close,
    conn,
  };
}

describe("hello validation", () => {
  const keys = [{ keyId: "owner", fingerprint: "aaaa-bbbb-cccc-dddd" }];
  it("accepts pinned keys and refuses unknown key fields", async () => {
    const s = setup();
    expect(await s.say(hello(null, { keys: [{ ...keys[0], extra: true }] }))).toMatchObject({
      ok: false,
      code: "local.invalid_hello",
    });
    expect(await s.say(hello(null, { keys }))).toEqual({ ok: true });
  });
  it("only reports strict security events from the current connection and preserves consent", async () => {
    const s = setup();
    await s.say(hello(null));
    const before = await s.revision();
    s.changed.length = 0;
    for (const event of [
      { type: "keys", keys, keysRevision: { epoch: "enrollment", revision: 2 } },
      { type: "signature.refused", kind: "host-call", reason: "rate_limited" },
    ]) {
      await s.frame({ ...event, extra: true });
      await s.handler.onFrame?.(DEVICE, event, { ...s.conn, connectionId: "old" });
      expect(s.changed).toEqual([]);
      await s.frame(event);
      expect(s.changed.splice(0)).toEqual([DEVICE]);
    }
    expect(await s.revision()).not.toEqual(before);
    expect(s.connections.get(DEVICE)?.consent).toEqual(consentOf());
    await s.frame({ type: "keys", keys, keysRevision: { epoch: "enrollment", revision: 1 } });
    expect(s.changed).toEqual([]);
  });

  it("reports a key change while offline on the same machine's next hello alone", async () => {
    const s = setup();
    await s.say(hello(null));
    const before = await s.revision();
    await s.close("offline");
    s.conn.connectionId = "reconnected";
    const updated = hello(null, { keysRevision: { epoch: "enrollment", revision: 2 } });
    expect(await s.say(updated)).toEqual({ ok: true });
    expect(await s.revision()).not.toBe(before);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    s.conn.connectionId = "again";
    await s.say(updated);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    await s.say(hello(null, { keysRevision: { epoch: "new", revision: 2 } }));
    expect(s.changed).toEqual([DEVICE, DEVICE, DEVICE]);
  });
  it("a hello that does not parse strictly is refused with local.invalid_hello and nothing is stored", async () => {
    const s = setup();
    const bodies: unknown[] = [
      null,
      "hello",
      [],
      { ...hello(null), extra: true },
      hello(null, { keysRevision: undefined }),
      hello(null, { keysRevision: { epoch: "enrollment", revision: 1, extra: true } }),
      // protocol 6 fields are unknown keys now
      { ...hello(null), mode: "os" },
      { ...hello(null), ownerCeiling: { version: 3, sequence: 1 } },
      { ...hello(null), consent: undefined },
      { ...hello(null), consent: { ...consentOf(), outsideSandbox: "always" } },
      { ...hello(null), roots: { ...ROOTS, workspace: "relative" } },
      // an unbound program cannot claim anything it would run
      { ...hello(null), permissionSupport: OUTSIDE },
      // a generation this provider never makes
      hello("not-a-number"),
      hello("1", { runtime: { runtimeHash: "short" } }),
      { ...hello("1"), runtimeIdentity: { ...RUNTIME, instanceGeneration: "2" } },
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
      expect(await s.say(hello(null, { home }))).toEqual({ ok: true });
      expect(s.connections.get(DEVICE)?.home).toBeNull();
    }
  });

  it("refuses a hello that claims another organization", async () => {
    const s = setup();
    const refused = await s.say({ ...hello(null), orgId: "org-2" });
    expect(refused).toMatchObject({ ok: false, code: "local.organization_mismatch" });
    expect(s.infos).toContainEqual({
      msg: "refused a machine's hello",
      fields: { deviceId: DEVICE, code: "local.organization_mismatch" },
    });
    expect(s.connections.size).toBe(0);
  });

  it("refuses to replace a connection recorded in another organization", async () => {
    const s = setup();
    expect(await s.say(hello(null))).toEqual({ ok: true });
    const stored = s.connections.get(DEVICE);
    expect(stored?.orgId).toBe(ORG);
    const refused = await s.handler.onHello(DEVICE, hello(null), signal(), {
      ...s.conn,
      orgId: "org-2",
      machineId: "foreign-machine",
    });
    expect(refused).toMatchObject({ ok: false, code: "local.organization_mismatch" });
    expect(s.connections.get(DEVICE)).toEqual(stored);
  });

  it("a device id that is not one of the kernel's is refused", async () => {
    const s = setup();
    const r = await s.handler.onHello("../etc", hello(null), signal(), s.conn);
    expect(r).toMatchObject({ ok: false, code: "local.invalid_hello" });
    expect(s.connections.size).toBe(0);
  });

  it("a hello the kernel names no machine or connection for is refused", async () => {
    const s = setup();
    for (const conn of [undefined, { machineId: "", connectionId: "c" }, { machineId: "m" }]) {
      const r = await s.handler.onHello(DEVICE, hello(null), signal(), conn as never);
      expect(r).toMatchObject({ ok: false, code: "local.invalid_hello" });
    }
    expect(s.connections.size).toBe(0);
  });

  it("a first hello is stored and tells the kernel the report changed", async () => {
    const s = setup();
    expect(await s.say(hello(null))).toEqual({ ok: true });
    expect(s.changed).toEqual([DEVICE]);
    expect(s.connections.get(DEVICE)).toMatchObject({
      roots: ROOTS,
      home: "/home/me",
      features: ["networkReport", "projects"],
      instanceGeneration: null,
      machineId: "machine-1",
      connectionId: "connection-1",
      machineEpoch: 0,
      consent: consentOf(),
    });
  });

  it("accepts a protocol 8 hello without mode and stores no mode", async () => {
    const s = setup();
    const body = hello("100");
    expect("mode" in body).toBe(false);
    await s.install("100");
    expect(await s.say(body)).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)).not.toHaveProperty("mode");
  });

  it("hello stores consent and reports it", async () => {
    const s = setup();
    await s.install("100");
    const consent = consentOf({
      revision: 4,
      outsideSandbox: "never",
      hostServices: "on",
      services: [{ id: "agents.claude", digest: `sha256:${HASH("9")}` }],
    });
    expect(await s.say(hello("100", { consent }))).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)?.consent).toEqual(consent);
    expect(s.changed).toEqual([DEVICE]);
    // the consent is part of the report revision: another consent in the next hello moves it
    const revision = await s.revision();
    expect(await s.say(hello("100", { consent: { ...consent, revision: 5 } }))).toEqual({
      ok: true,
    });
    expect(await s.revision()).not.toBe(revision);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    // and shown in the report, in both languages
    const report = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(report.limits).toContainEqual({
      label: { en: "Outside the sandbox", zh: "沙箱外运行" },
      value: { en: "off", zh: "关闭" },
    });
    expect(report.limits).toContainEqual({
      label: { en: "Host services", zh: "主机服务" },
      value: { en: "on", zh: "开启" },
    });
    expect(report.limits).toContainEqual({
      label: { en: "Approved host services", zh: "已批准的主机服务" },
      value: { en: "1" },
    });
  });

  it("keeps hostServices in the stored hello features", async () => {
    const s = setup();
    const features = ["networkReport", "projects", "hostServices"];
    expect(await s.say(hello(null, { features }))).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)?.features).toEqual(features);
  });

  it("the same hello twice does not call reportChanged the second time", async () => {
    const s = setup();
    await s.install("100");
    expect(await s.say(hello("100"))).toEqual({ ok: true });
    const revision = await s.revision();
    expect(await s.say(hello("100"))).toEqual({ ok: true });
    expect(s.changed).toEqual([DEVICE]);
    expect(await s.revision()).toBe(revision);
  });

  it("a hello whose runtime identity differs from the installed binding is refused with local.identity_mismatch", async () => {
    const s = setup();
    await s.install("100");
    const r = await s.say(hello("100", { runtime: { imageFingerprint: HASH("d") } }));
    expect(r).toMatchObject({ ok: false, code: "local.identity_mismatch" });
    expect(s.connections.size).toBe(0);
    expect(s.rows.get(DEVICE)?.unattested).toBeUndefined();
    expect(s.changed).toEqual([]);
  });

  it("a hello naming a generation this provider never bound is refused", async () => {
    const s = setup();
    await s.install("100");
    const r = await s.say(hello("101"));
    expect(r).toMatchObject({ ok: false, code: "local.identity_mismatch" });
  });
});

describe("binding attestation", () => {
  it("an unbound hello marks the installed binding unattested: the instance is gone", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100"));
    const revision = await s.revision();
    // the program restarted under a new runtime: it comes back unbound
    expect(await s.say(hello(null))).toEqual({ ok: true });
    expect(s.rows.get(DEVICE)?.unattested).toBe(true);
    expect(await s.revision()).not.toBe(revision);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    // the support stays readable (the kernel records it before a use); the operation is gone
    expect((await supportFor(s.store, s.handle("100"))).unavailableReason).toBeUndefined();
    expect(await s.operationGone("100")).toBe(true);
    // the kernel recreates: the next generation installs attested
    await s.install("101");
    expect(s.rows.get(DEVICE)?.unattested).toBeUndefined();
    expect((await supportFor(s.store, s.handle("101"))).unavailableReason).toBeUndefined();
    expect(await s.operationGone("101")).toBe(false);
  });

  it("a bound hello attesting the binding refreshes its support from the hello", async () => {
    const s = setup();
    await s.install("100", { support: SUPPORT });
    await s.say(hello("100"));
    expect(s.rows.get(DEVICE)?.installed?.permissionSupport).toEqual(OUTSIDE);
    // the support moved: the revision too
    expect(s.changed).toEqual([DEVICE]);
  });
});

describe("consent events", () => {
  it("a consent event goes through reportChanged and narrows the support", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100", { consent: consentOf({ revision: 1 }) }));
    expect((await supportFor(s.store, s.handle("100"))).outsideSandbox).toBe(true);
    const revision = await s.revision();
    const never = consentOf({ revision: 2, outsideSandbox: "never" });
    await s.frame(consentEvent(never));
    expect(s.connections.get(DEVICE)?.consent).toEqual(never);
    expect(await s.revision()).not.toBe(revision);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    // the same event again is no change
    await s.frame(consentEvent(never));
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    // never: no call may run outside the sandbox; the open internet stays open
    const narrowed = await supportFor(s.store, s.handle("100"));
    expect(narrowed.outsideSandbox).toBe(false);
    expect(narrowed.network.openPublic).toBe(true);
    const report = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(report.description.en).toContain("the owner keeps every call in the sandbox");
    expect(report.changeHint).toBeUndefined();
  });

  it("off still offers running outside the sandbox: the machine asks its owner first", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100", { consent: consentOf({ outsideSandbox: "off" }) }));
    expect((await supportFor(s.store, s.handle("100"))).outsideSandbox).toBe(true);
    const report = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(report.description.en).toContain("after the owner's yes on the computer");
  });

  it("an older consent revision than the stored one is ignored", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100", { consent: consentOf({ revision: 3, outsideSandbox: "never" }) }));
    await s.frame(consentEvent(consentOf({ revision: 2, outsideSandbox: "on" })));
    expect(s.connections.get(DEVICE)?.consent?.outsideSandbox).toBe("never");
    // the same revision with other contents is no newer consent either
    await s.frame(consentEvent(consentOf({ revision: 3, outsideSandbox: "on" })));
    expect(s.connections.get(DEVICE)?.consent?.outsideSandbox).toBe("never");
    expect(s.changed).toEqual([DEVICE]);
    expect((await supportFor(s.store, s.handle("100"))).outsideSandbox).toBe(false);
  });

  it("a consent from another consent file is newer whatever its revision", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100", { consent: consentOf({ epoch: "a", revision: 9 }) }));
    // the owner deleted the consent file: the machine starts a new epoch, counting from 1 again
    const fresh = consentOf({ epoch: "b", revision: 1, outsideSandbox: "never" });
    await s.frame(consentEvent(fresh));
    expect(s.connections.get(DEVICE)?.consent).toEqual(fresh);
    expect(s.changed).toEqual([DEVICE, DEVICE]);
    expect((await supportFor(s.store, s.handle("100"))).outsideSandbox).toBe(false);
  });

  it("an invalid frame is dropped with a warning and changes nothing", async () => {
    const s = setup();
    await s.say(hello(null));
    for (const frame of [
      null,
      { type: "other" },
      // the protocol 6 policy event is not read
      { type: "policy", policy: { allowedDomains: [] }, ownerCeiling: { sequence: 1 } },
      { type: "consent", consent: { ...consentOf(), revision: -1 } },
      { ...consentEvent(consentOf()), extra: 1 },
    ])
      await s.frame(frame);
    expect(s.warnings).toHaveLength(5);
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
    await s.say(hello(null));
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

  it("logs a malformed service event acknowledgement", async () => {
    const s = setup();
    await s.say(hello(null));
    s.dial.state.answer = () => ({ ok: true, result: false });
    await s.frame(event());
    expect(s.warnings).toHaveLength(1);
  });

  it("does not ack when serviceEvent rejects", async () => {
    const s = setup();
    await s.say(hello(null));
    s.devices.serviceEvent = async () => {
      throw new Error("database down");
    };
    await s.frame(event());
    expect(acks(s)).toEqual([]);
    expect(s.warnings).toHaveLength(1);
  });

  it("an ack the machine does not take is logged; the event stays stored", async () => {
    const s = setup();
    await s.say(hello(null));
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
    await s.say(hello(null));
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
    await s.say(hello(null));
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
    for (const revision of [0, 9]) {
      const s = setup();
      await s.install("100");
      await s.say(hello("100", { consent: consentOf({ revision: 7 }) }));
      const before = await s.revision();
      // `capybara-device login` again, on this computer or another: a new machine id
      s.conn.machineId = "machine-2";
      s.conn.connectionId = "connection-2";
      const fresh = consentOf({ revision, outsideSandbox: "off" });
      expect(await s.say(hello(null, { consent: fresh }))).toEqual({ ok: true });
      expect(s.connections.get(DEVICE)).toMatchObject({
        machineId: "machine-2",
        connectionId: "connection-2",
        machineEpoch: 1,
        consent: fresh,
      });
      // the old credential's generation is gone
      expect(s.rows.get(DEVICE)?.unattested).toBe(true);
      expect(await s.revision()).not.toBe(before);
      expect(s.changed.at(-1)).toBe(DEVICE);
    }
  });

  it("another machine never attests the installed binding, even naming its generation", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100"));
    s.conn.machineId = "machine-2";
    expect(await s.say(hello("100", { runtime: { runtimeHash: HASH("f") } }))).toEqual({
      ok: true,
    });
    expect(s.rows.get(DEVICE)?.unattested).toBe(true);
    expect(await s.operationGone("100")).toBe(true);
  });

  it("replaced: a takeover by the same machine keeps the revision, another machine's hello moves it", async () => {
    const s = setup();
    await s.install("100");
    await s.say(hello("100"));
    const revision = await s.revision();
    // the same machine reconnects: the old connection closes as replaced, the new one says hello
    await s.close("replaced");
    s.conn.connectionId = "connection-2";
    expect(await s.say(hello("100"))).toEqual({ ok: true });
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
    expect(await s.say(hello(null))).toEqual({ ok: true });
    expect(s.connections.get(DEVICE)?.machineEpoch).toBe(1);
    expect(await s.revision()).not.toBe(revision);
  });

  it("revoked moves the revision only for the recorded machine; offline changes nothing", async () => {
    const s = setup();
    await s.say(hello(null));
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
    await s.say(hello(null, { consent: consentOf({ revision: 1 }) }));
    const revision = await s.revision();
    const off = consentEvent(consentOf({ revision: 2, outsideSandbox: "never" }));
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

describe("report and permission support", () => {
  it("report describes what the device may do in en and zh, never as local or cloud", async () => {
    const s = setup();
    await s.say(hello(null, { consent: consentOf({ outsideSandbox: "never" }) }));
    const r = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(r.description).toEqual({
      en: "Reads the computer except secrets and other connections; writes in the project (if any), workspace and temp; internet and localhost open; private addresses need approval; the owner keeps every call in the sandbox; trusted plugins ask the owner to run programs.",
      zh: "读取整台电脑（密钥和其他连接除外）；在项目（如有）、工作区和临时目录中写入；可访问互联网和 localhost；访问内网地址需批准；电脑主人让每个调用都留在沙箱内；平台信任的插件运行程序前先征得电脑主人同意。",
    });
    for (const text of [r.description.en, r.description.zh])
      expect(text).not.toMatch(/\blocal\b|cloud|本机|云|企业|\bagent/i);
    expect(r.home).toBe("/home/me");
    expect(r.reset).toBe(false);
    expect(r.limits).toEqual([
      { label: { en: "Outside the sandbox", zh: "沙箱外运行" }, value: { en: "off", zh: "关闭" } },
      {
        label: { en: "Host services", zh: "主机服务" },
        value: { en: "asks on the computer first", zh: "先在电脑上询问" },
      },
    ]);
  });

  it("report describes running outside the sandbox per approved call and host services on", async () => {
    const s = setup();
    await s.say(hello(null, { consent: consentOf({ outsideSandbox: "on", hostServices: "on" }) }));
    const r = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(r.description.en).toContain("outside the sandbox only per approved call");
    expect(r.description.en).toContain("trusted plugins may run programs as the owner");
    expect(r.description.zh).toContain("仅在获批的单次调用中在沙箱外运行");
  });

  it("before any hello the report says the computer is not connected", async () => {
    const s = setup();
    const r = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    expect(r.description.en).toContain("Waiting for the computer");
    expect(r.limits).toEqual([]);
  });

  it("another org reads the device as never connected", async () => {
    const s = setup();
    await s.say(hello(null));
    const own = await reportFor(s.store, { deviceId: DEVICE, orgId: ORG });
    const other = await reportFor(s.store, { deviceId: DEVICE, orgId: "org-2" });
    expect(other.description.en).toContain("Waiting for the computer");
    expect(other.revision).not.toBe(own.revision);
    expect(other.home).toBeNull();
  });

  it("the revision moves with a new generation, a new environment fingerprint and a rewritten support", async () => {
    const s = setup();
    await s.say(hello(null));
    await s.install("100");
    const first = await s.revision();
    await s.install("101");
    const second = await s.revision();
    expect(second).not.toBe(first);
    await s.install("102", { runtime: { imageFingerprint: HASH("e") } });
    const third = await s.revision();
    expect(third).not.toBe(second);
    // a resume re-verifying the same generation with another support
    await s.store.installBinding(
      DEVICE,
      "102",
      "binding-102",
      {
        runtimeIdentity: { ...RUNTIME, imageFingerprint: HASH("e"), instanceGeneration: "102" },
        permissionSupport: SUPPORT,
      },
      viaOf((await s.store.state(DEVICE)).connection),
    );
    expect(await s.revision()).not.toBe(third);
  });

  it("permission support is the installed binding's, closed otherwise; operations of a dead generation are gone", async () => {
    const s = setup();
    const foreign = await supportFor(s.store, { id: DEVICE });
    expect(foreign.unavailableReason).toBeDefined();
    expect((await supportFor(s.store, s.handle("100"))).unavailableReason).toBeDefined();
    expect(await s.operationGone("100")).toBe(true);
    await s.store.commitBinding(
      {
        deviceId: DEVICE,
        instanceId: DEVICE,
        generation: "100",
        bindingId: "b",
        previousGeneration: null,
        status: "awaiting-device",
      },
      null,
    );
    expect((await supportFor(s.store, s.handle("100"))).unavailableReason).toContain(
      "not complete",
    );
    await s.install("101");
    // no hello stored yet: closed
    expect((await supportFor(s.store, s.handle("101"))).unavailableReason).toBeDefined();
    await s.say(hello("101"));
    // what the machine attested, the open internet included
    expect(await supportFor(s.store, s.handle("101"))).toEqual(OUTSIDE);
    // a machine's own loopback claim is never reported: the device has no loopback grants
    const claim = { ...OUTSIDE, network: { ...OUTSIDE.network, loopbackPorts: true } };
    await s.install("102", { support: claim });
    await s.say(hello("102", { permissionSupport: claim }));
    expect((await supportFor(s.store, s.handle("102"))).network.loopbackPorts).toBeUndefined();
    // an older handle: the machine holds the newer generation, so its operations are gone
    expect(await s.operationGone("100")).toBe(true);
    expect(await s.operationGone("102")).toBe(false);
  });

  it("deleting the device forgets its rows", async () => {
    const s = setup();
    await s.say(hello(null));
    await s.install("100");
    const dial = fakeDialIn();
    const provider = createDeviceLocalProvider(
      { dialIn: dial.channel, log: fakeLog().log },
      s.store,
    );
    await provider.destroyFileSystem({ id: DEVICE }, signal());
    expect(s.connections.size).toBe(0);
    expect(s.rows.size).toBe(0);
    expect(dial.sent).toEqual([]);
  });
});
