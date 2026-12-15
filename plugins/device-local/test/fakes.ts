import type {
  DeviceStream,
  DialInChannel,
  MachineConsent,
  OperationRules,
  SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import type { DeviceOp } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  type Binding,
  type Connection,
  type DeviceLocalStore,
  type DeviceRows,
  storeOver,
} from "../src/index.js";
import { storedFeatures } from "../src/pg-rows.js";
import { ConnectionOrganizationMismatch } from "../src/store.js";

/** What a fake machine answers one request with: the protocol 10 response body, or a throw. */
export type Answer = { ok: true; result: unknown } | { ok: false; error: unknown } | unknown;

/** One request the fake channel relayed: the body, the device and the options it was sent with. */
export interface SentRequest {
  deviceId: string;
  op: DeviceOp;
  args: Record<string, unknown>;
  /** The whole relayed body (service ops have no `args`). */
  body: unknown;
  expectedConnectionId: string | undefined;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

/**
 * A fake `ctx.dialIn`: records every request body and answers it with `answer` (a response body;
 * a throw is the channel's own error). `online` is what `ctx.dialIn.online` answers, `capacity`
 * the negotiated frame capacity `ctx.dialIn.capacity` answers (null: no machine holds the device).
 */
export function fakeDialIn(
  answer: (req: SentRequest) => Answer | Promise<Answer> = () => ({ ok: true, result: null }),
) {
  const sent: SentRequest[] = [];
  const state: {
    online: boolean;
    answer: typeof answer;
    capacity: number | null | (() => never);
    /** What `openStream` does; default: throws (no stream expected). */
    openStream: (deviceId: string, body: unknown) => Promise<DeviceStream>;
  } = {
    online: true,
    answer,
    capacity: 16 * 1024 * 1024,
    openStream: async () => {
      throw new Error("openStream not expected");
    },
  };
  const streams: {
    expectedConnectionId: string | undefined;
    deviceId: string;
    body: unknown;
    signal: AbortSignal;
  }[] = [];
  const channel: DialInChannel = {
    async request(deviceId, frame, opts) {
      const body = frame as { op: DeviceOp; args: Record<string, unknown> };
      const req: SentRequest = {
        deviceId,
        op: body.op,
        args: body.args,
        body: frame,
        expectedConnectionId: opts.expectedConnectionId,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      };
      sent.push(req);
      return await state.answer(req);
    },
    async online() {
      return state.online;
    },
    async capacity() {
      const c = state.capacity;
      if (typeof c === "function") return c();
      return c === null ? null : { maxFrameBytes: c };
    },
    async stop() {},
    async openStream(deviceId, body, opts) {
      streams.push({
        expectedConnectionId: opts.expectedConnectionId,
        deviceId,
        body,
        signal: opts.signal,
      });
      return await state.openStream(deviceId, body);
    },
  };
  return { channel, sent, streams, state, ops: () => sent.map((r) => r.op) };
}

/** A silent `ctx.log` that records info and warning messages. */
export function fakeLog() {
  const warnings: { msg: string; fields: unknown }[] = [];
  const infos: typeof warnings = [];
  const log = {
    debug() {},
    info(msg: string, fields?: unknown) {
      infos.push({ msg, fields });
    },
    warn(msg: string, fields?: unknown) {
      warnings.push({ msg, fields });
    },
    error() {},
    child() {
      return log;
    },
  };
  return { log: log as never, infos, warnings };
}

/**
 * In-memory {@link DeviceRows}: `rows` holds the bindings, `connections` the connections; a change
 * runs on copies and writes what it returns, as the PG rows do under their lock.
 */
export function memoryRows() {
  const rows = new Map<string, Binding>();
  const connections = new Map<string, Connection>();
  const copy = <T>(v: T | undefined): T | null => (v === undefined ? null : structuredClone(v));
  // a connection read back keeps the known features only, as the PG rows' column does
  const readBack = (c: Connection | undefined): Connection | null =>
    c === undefined ? null : { ...structuredClone(c), features: storedFeatures(c.features) };
  const fileSystems = new Map<string, import("../src/store.js").FileSystemRecord>();
  const busy = new Set<string>();
  const api: DeviceRows = {
    async lifecycle(id, fn) {
      if (busy.has(id)) throw new Error("Lifecycle busy");
      busy.add(id);
      try {
        return await fn(await api.read(id));
      } finally {
        busy.delete(id);
      }
    },
    async deviceOfFileSystem(id) {
      return [...fileSystems].find(([, fs]) => fs.id === id)?.[0];
    },
    async read(deviceId) {
      return { connection: readBack(connections.get(deviceId)), binding: copy(rows.get(deviceId)) };
    },
    async change(deviceId, fn, withFileSystem) {
      const fs = fileSystems.get(deviceId);
      const c = fn({
        ...(await api.read(deviceId)),
        ...(withFileSystem && { scopedOrgId: "org-1", ...(fs && { fileSystem: fs }) }),
      });
      if (c.fileSystem) {
        fileSystems.set(deviceId, c.fileSystem);
        if (c.fileSystem.deleted) await api.forget(deviceId);
      }
      if (c.connection) {
        const previous = connections.get(deviceId);
        if (previous && previous.orgId !== c.connection.orgId)
          throw new ConnectionOrganizationMismatch("The device key is already assigned");
        connections.set(deviceId, structuredClone(c.connection));
      }
      if (c.binding) rows.set(deviceId, structuredClone(c.binding));
      return c.result;
    },
    async connectionOf(deviceId, orgId) {
      const c = connections.get(deviceId);
      return c?.orgId === orgId ? readBack(c) : null;
    },
    async forget(deviceId) {
      rows.delete(deviceId);
      connections.delete(deviceId);
    },
  };
  return { api, rows, connections };
}

/** An in-memory {@link DeviceLocalStore} with the conditional writes the real one makes. */
export function memoryStore() {
  const { api, rows, connections } = memoryRows();
  return { store: storeOver(api), rows, connections };
}

export const LIMITS: SandboxLimits = {
  cpu: 2,
  memoryMb: 1024,
  diskMb: 2048,
  maxCommandSeconds: 120,
};

export const ROOTS = {
  workspace: "/home/me/.capybara/workspace/dev-1",
  skills: "/home/me/.capybara/devices/dev-1/skills",
  tmp: "/home/me/.capybara/devices/dev-1/tmp",
};

export const consentOf = (over: Partial<MachineConsent> = {}): MachineConsent => ({
  epoch: "epoch-1",
  revision: 1,
  outsideSandbox: true,
  hostServices: false,

  ...over,
});

export const RULES: OperationRules = {
  writeRoots: [ROOTS.workspace, ROOTS.tmp],
  privateHosts: ["db.corp:5432"],
  publicNetwork: "open",
};

export const signal = () => AbortSignal.timeout(10_000);

/** The rejection of `p` (undefined when it resolves). */
export const rejection = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );
