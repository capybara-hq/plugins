import { randomUUID } from "node:crypto";
import {
  CLOCK_SKEW_MS,
  DeviceOfflineError,
  DeviceRequestNotSentError,
  deviceExecTag,
  FileSystemGoneError,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { describe, expect, it } from "vitest";
import {
  createDeviceLocalProvider,
  createDialInHandler,
  FRAME_ENVELOPE_BYTES,
} from "../src/index.js";
import {
  consentOf,
  fakeDialIn,
  fakeLog,
  LIMITS,
  memoryStore,
  ROOTS,
  RULES,
  signal,
} from "./fakes.js";

const id = "dev-1";
const orgId = "org-1";
const now = Date.now();
const tag = () => deviceExecTag(now, randomUUID());
const request = () => ({
  command: "echo ok",
  authoritySource: "auto" as const,
  actor: { accountId: "owner", conversationId: "conv" },
  tag: tag(),
  maxOutputBytes: 256,
  timeoutMs: 1000,
  rules: RULES,
});
const tree = { service: "local-agents.agents", placementId: "place", treeId: "tree" };
const result = { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, truncated: false };
const ok = (result: unknown) => ({ ok: true, result });

async function setup() {
  const { store, rows, connections } = memoryStore();
  const dial = fakeDialIn(() => ok({ roots: ROOTS }));
  const ctx = {
    dialIn: dial.channel,
    log: fakeLog().log,
    devices: { async reportChanged() {}, async serviceEvent() {} },
  };
  const handler = createDialInHandler(ctx, store);
  const conn = { orgId, machineId: "machine", connectionId: "connection" };
  const hello = { roots: ROOTS, sessionIsolation: false, consent: consentOf() };
  expect(await handler.onHello(id, hello, signal(), conn)).toEqual({ ok: true });
  const provider = createDeviceLocalProvider({ dialIn: ctx.dialIn, log: ctx.log }, store, {
    now: () => now,
  });
  const name = `cap-device-${id}`;
  const fileSystem = await provider.createFileSystem({ name, limits: LIMITS, signal: signal() });
  const create = (token = 1) =>
    provider.create({
      name,
      fileSystem,
      limits: LIMITS,
      rules: RULES,
      signal: signal(),
      fence: { token },
    });
  const h = await create();
  return {
    store,
    dial,
    provider,
    fileSystem,
    h,
    create,
    rows,
    connections,
    handler,
    conn,
    hello,
    name,
  };
}

describe("protocol 10 relay", () => {
  it.each(["handle", "name"])(
    "reserves destroy by %s before dispatch and keeps interrupted cleanup retryable",
    async (path) => {
      const { provider, h, name, create, dial, rows } = await setup();
      const destroy = () =>
        path === "handle"
          ? provider.destroy(h, signal(), { token: 4 })
          : provider.destroyByName(name, signal(), { token: 4 });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      dial.state.answer = async () => {
        await held;
        throw new Error("lost receipt");
      };
      const pending = destroy();
      while (dial.sent.length < 2) await new Promise((resolve) => setImmediate(resolve));
      try {
        expect(rows.get(id)).toMatchObject({ status: "destroying", fenceToken: 4 });
        await expect(create(3)).rejects.toMatchObject({ current: 4 });
        await expect(create(5)).rejects.toThrow();
        await expect(provider.exec(h, request(), signal())).rejects.toBeInstanceOf(
          SandboxGoneError,
        );
      } finally {
        release();
        await expect(pending).rejects.toThrow("lost receipt");
      }
      dial.state.answer = () => ok(null);
      await destroy();
      expect(rows.get(id)).toMatchObject({ status: "retired", fenceToken: 4 });
      expect(dial.sent.map((r) => r.expectedConnectionId)).toEqual([
        "connection",
        "connection",
        "connection",
      ]);
    },
  );
  it("distinguishes deleted filesystem identities from offline devices, even across another hello", async () => {
    const { provider, create, fileSystem, handler, hello, conn, name } = await setup();
    const allocate = (name: string) =>
      provider.createFileSystem({ name, limits: LIMITS, signal: signal() });
    expect(await allocate(name)).toEqual(fileSystem);
    await provider.destroyFileSystem(fileSystem, signal());
    await expect(create()).rejects.toBeInstanceOf(FileSystemGoneError);
    const replacement = await allocate(name);
    expect(replacement).not.toEqual(fileSystem);
    await handler.onHello(id, hello, signal(), conn);
    await expect(create()).rejects.toBeInstanceOf(FileSystemGoneError);
    await provider.destroyFileSystem(fileSystem, signal());
    expect(await allocate(name)).toEqual(replacement);
    const fresh = "cap-device-conformance-abcdef";
    const fs = await allocate(fresh);
    const start = () =>
      provider.create({
        name: fresh,
        fileSystem: fs,
        limits: LIMITS,
        rules: RULES,
        signal: signal(),
        fence: { token: 1 },
      });
    await expect(start()).rejects.toBeInstanceOf(DeviceOfflineError);
    await provider.destroyFileSystem(fs, signal());
    await expect(start()).rejects.toBeInstanceOf(FileSystemGoneError);
    await provider.destroyFileSystemByName(fresh, signal());
  });
  it("checks both endpoints of the requested tail window", async () => {
    const { provider, h, dial } = await setup();
    for (const nextByte of [9, 10, 14, 15, 999]) {
      dial.state.answer = () => ok({ stdout: "", stderr: "", nextByte, truncated: true });
      const read = provider.backgroundTail(h, { tag: tag(), fromByte: 10, maxBytes: 4 }, signal());
      if (nextByte === 10 || nextByte === 14)
        await expect(read).resolves.toMatchObject({ nextByte });
      else await expect(read).rejects.toThrow(/cursor/);
    }
  });
  it("owns a protocol 10 device and sends explicit rules at create and resume", async () => {
    const { dial, provider, h } = await setup();
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/10");
    expect(provider.declarations).toEqual({
      owner: true,
      outsideSandbox: true,
      privateHosts: true,
      hostServices: true,
      egressAllowlist: false,
    });
    expect(dial.ops()).toEqual(["create"]);
    expect(dial.sent[0]?.args).toEqual({ limits: LIMITS, rules: RULES });
    dial.state.answer = ({ op }) => ok(op === "resume" ? { state: "resumed" } : null);
    await provider.suspend(h, signal());
    expect(await provider.resume(h, { rules: RULES }, signal())).toBe("resumed");
    expect(dial.sent.at(-1)?.body).toEqual({ op: "resume", args: { rules: RULES } });
    await provider.destroy(h, signal(), { token: 2 });
    expect(await provider.resume(h, { rules: RULES }, signal())).toBe("gone");
    await expect(provider.kill(h, { tags: [tag()] }, signal())).rejects.toBeInstanceOf(
      SandboxGoneError,
    );
    expect(dial.ops()).toEqual(["create", "suspend", "resume", "destroy"]);
  });
  it("refuses stale holders and superseded generations before dispatch", async () => {
    const { provider, h, create, dial, name } = await setup();
    await create(4);
    await expect(create(3)).rejects.toMatchObject({ current: 4 });
    await expect(provider.destroyByName(name, signal(), { token: 2 })).rejects.toMatchObject({
      current: 4,
    });
    expect(await provider.resume(h, { rules: RULES }, signal())).toBe("gone");
    await expect(provider.exec(h, request(), signal())).rejects.toBeInstanceOf(SandboxGoneError);
    expect(dial.ops()).toEqual(["create", "create"]);
  });
  it.each(["suspend", "resume"] as const)(
    "serializes %s with replacement while the relay resolves the same holder",
    async (op) => {
      const { provider, h, dial, store, create } = await setup();
      const other = createDeviceLocalProvider({ dialIn: dial.channel, log: fakeLog().log }, store);
      const original = dial.channel.request.bind(dial.channel);
      let release!: () => void, entered!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      const pending = new Promise<void>((r) => {
        entered = r;
      });
      dial.channel.request = async (device, body, opts) => {
        if ((body as { op: string }).op === op) {
          entered();
          await held;
        }
        return original(device, body, opts);
      };
      dial.state.answer = ({ op }) =>
        ok(op === "resume" ? { state: "resumed" } : op === "create" ? { roots: ROOTS } : null);
      const running =
        op === "resume"
          ? provider.resume(h, { rules: RULES }, signal())
          : provider.suspend(h, signal());
      const result = running.catch((error) => error);
      await pending;
      try {
        await expect(other.destroy(h, signal(), { token: 2 })).rejects.toThrow(/in progress|busy/);
        await expect(create(3)).rejects.toThrow();
        expect(dial.ops()).toEqual(["create"]);
      } finally {
        release();
        await result;
      }
      await other.destroy(h, signal(), { token: 2 });
      await create(3);
      expect(dial.ops()).toEqual(["create", op, "destroy", "create"]);
      expect(dial.sent[1]?.expectedConnectionId).toBe("connection");
    },
  );
  it.each(["suspend", "resume"] as const)(
    "rejects %s as not sent when the same machine reconnects before the lifecycle lock",
    async (op) => {
      const { provider, h, dial, store, handler, conn, hello, rows } = await setup();
      const generation = rows.get(h.id)?.generation;
      const locked = store.lifecycle;
      store.lifecycle = async (device, fn) => {
        expect(
          await handler.onHello(device, hello, signal(), { ...conn, connectionId: "new-socket" }),
        ).toEqual({ ok: true });
        return locked(device, fn);
      };
      const result =
        op === "suspend"
          ? provider.suspend(h, signal())
          : provider.resume(h, { rules: RULES }, signal());
      await expect(result).rejects.toMatchObject({ notSent: true });
      expect(rows.get(h.id)).toMatchObject({ status: "active", generation });
      expect(dial.ops()).toEqual(["create"]);
    },
  );
  it("pins dispatch even when the connection is replaced between admission and queueing", async () => {
    const { dial, provider, h, connections, conn, hello, handler } = await setup();
    dial.state.answer = async (req) => {
      await handler.onHello(id, hello, signal(), { ...conn, connectionId: "next" });
      if (req.expectedConnectionId !== connections.get(id)?.connectionId)
        throw new DeviceOfflineError(id);
      return ok(result);
    };
    await expect(provider.exec(h, request(), signal())).rejects.toBeInstanceOf(DeviceOfflineError);
    expect(dial.sent.at(-1)?.expectedConnectionId).toBe("connection");
  });
  it("keeps the command source, rules, actor and tag intact across the relay", async () => {
    const { provider, h, dial } = await setup();
    const req = request();
    const startedAt = new Date().toISOString();
    const tail = { stdout: "abc", stderr: "", nextByte: 6, truncated: true };
    dial.state.answer = ({ op }) =>
      ok(
        op === "exec"
          ? result
          : op === "backgroundStart"
            ? { startedAt }
            : op === "backgroundStatus"
              ? { state: "too_old" }
              : tail,
      );
    expect(await provider.exec(h, req, signal())).toEqual(result);
    expect(dial.sent[1]?.body).toEqual({ op: "exec", args: req });
    expect(dial.sent[1]?.args.authoritySource).toBe("auto");
    const background = {
      ...req,
      authoritySource: "once" as const,
      tag: tag(),
      background: { taskId: "bt_abcdef", outputPath: "/tmp/log", retainUntilMs: now + 5000 },
    };
    expect(await provider.startBackground(h, background, signal())).toEqual({ startedAt });
    expect(dial.sent[2]?.args).toEqual(background);
    const ref = { tag: background.tag };
    expect(await provider.backgroundStatus(h, ref, signal())).toEqual({ state: "too_old" });
    expect(
      await provider.backgroundTail(h, { ...ref, fromByte: 3, maxBytes: 4 }, signal()),
    ).toEqual(tail);
    expect(dial.sent.slice(3).map((r) => r.args.tag)).toEqual([ref.tag, ref.tag]);
  });
  it("rejects legacy deadlines, missing or invalid sources and caller-supplied routing", async () => {
    const { provider, h, dial } = await setup();
    const missing: Partial<ReturnType<typeof request>> = request();
    delete missing.authoritySource;
    for (const args of [
      missing,
      { ...missing, authoritySource: "invalid" },
      { ...request(), orgId: "other" },
      { ...request(), connectionId: "new" },
      {
        ...request(),
        deadline: { lineageId: "grant", revision: 2, expiresAt: now + 60000, remainingMs: 30000 },
      },
    ]) {
      await expect(provider.exec(h, args as never, signal())).rejects.toThrow();
      await expect(
        provider.startBackground(
          h,
          {
            ...args,
            background: { taskId: "bt_abcdef", outputPath: "/tmp/log", retainUntilMs: now + 5000 },
          } as never,
          signal(),
        ),
      ).rejects.toThrow();
    }
    expect(dial.ops()).toEqual(["create"]);
  });

  it.each(["connection", "generation"] as const)(
    "treats a command result as unknown after a %s change",
    async (change) => {
      const { provider, h, dial, connections, rows } = await setup();
      const connection = connections.get(id),
        binding = rows.get(id);
      if (!connection || !binding) throw new Error("Missing holder");
      dial.state.answer = () => {
        if (change === "connection")
          connections.set(id, { ...connection, connectionId: "replacement" });
        else rows.set(id, { ...binding, generation: "replacement" });
        return ok(result);
      };
      await expect(provider.exec(h, request(), signal())).rejects.toBeInstanceOf(
        SandboxOperationOutcomeUnknownError,
      );
      expect(dial.ops()).toEqual(["create", "exec"]);
    },
  );
  it("reports an unsent stop when the holder changes before the first batch", async () => {
    const { provider, h, dial, connections } = await setup();
    const initial = connections.get(id);
    if (!initial) throw new Error("Missing connection");
    const capacity = dial.channel.capacity.bind(dial.channel);
    dial.channel.capacity = async (...args) => {
      connections.set(id, { ...initial, connectionId: "replacement" });
      return capacity(...args);
    };
    await expect(provider.kill(h, { tags: [tag()] }, signal())).rejects.toBeInstanceOf(
      DeviceRequestNotSentError,
    );
    expect(dial.ops()).toEqual(["create"]);
  });
  it("copies the source before waiting for admission", async () => {
    const { provider, h, dial } = await setup();
    dial.state.answer = () => ok(result);
    const req = request();
    const pending = provider.exec(h, req, signal());
    Object.assign(req, { authoritySource: "once" });
    await pending;
    expect(dial.sent[1]?.args.authoritySource).toBe("auto");
  });

  it("rejects malformed and future tags, legacy approvals, invalid rules and foreground background options", async () => {
    const { provider, h, dial } = await setup();
    for (const bad of [randomUUID(), "bad", deviceExecTag(now + CLOCK_SKEW_MS + 1, randomUUID())]) {
      for (const run of [provider.exec, provider.startBackground])
        await expect(run(h, { ...request(), tag: bad }, signal())).rejects.toThrow();
    }
    for (const extra of [
      { approvals: [] },
      { writeRoots: "instance" },
      { publicNetwork: { kind: "allowlist", hosts: [] } },
    ]) {
      await expect(
        provider.exec(h, { ...request(), rules: { ...RULES, ...extra } } as never, signal()),
      ).rejects.toThrow();
    }
    const bg = {
      ...request(),
      background: { taskId: "bt_abcdef", outputPath: "/tmp/log", retainUntilMs: now },
    };
    await expect(provider.exec(h, bg, signal())).rejects.toThrow();
    await expect(provider.exec(h, request(), AbortSignal.abort())).rejects.toThrow();
    expect(dial.ops()).toEqual(["create"]);
  });
  it("relays file rules and binary data and keeps list and scan free of authority", async () => {
    const { provider, h, dial } = await setup();
    const path = "/work/a";
    dial.state.capacity = FRAME_ENVELOPE_BYTES + 4;
    dial.state.answer = ({ op }) =>
      ok(op === "readFile" ? { dataB64: "AQI=", truncated: true } : op === "scan" ? [] : null);
    const file = { path, rules: RULES };
    expect(await provider.readFile(h, { ...file, maxBytes: 100 }, signal())).toEqual({
      data: new Uint8Array([1, 2]),
      truncated: true,
    });
    expect(dial.sent[1]?.args).toEqual({ ...file, maxBytes: 3 });
    await provider.writeFile(h, { ...file, bytes: new Uint8Array([1, 2]) }, signal());
    expect(dial.sent[2]?.args).toEqual({ ...file, dataB64: "AQI=" });
    await expect(
      provider.writeFile(h, { ...file, bytes: new Uint8Array(4) }, signal()),
    ).rejects.toThrow(/large/);
    await provider.stat(h, file, signal());
    await provider.list?.(h, path, { limit: 10, signal: signal() });
    await provider.scan?.(h, path, { signal: signal() });
    expect(dial.sent.slice(3).map((r) => r.args)).toEqual([
      file,
      { path, limit: 10 },
      { base: path },
    ]);
    await expect(
      provider.stat(h, { path, rules: { ...RULES, outsideSandbox: true } }, signal()),
    ).rejects.toThrow();
    dial.state.capacity = null;
    await expect(provider.readFile(h, { ...file, maxBytes: 100 }, signal())).rejects.toBeInstanceOf(
      DeviceOfflineError,
    );
  });
  it("rejects a legacy protocol 8 operation ID without sending a stop or claiming a tombstone", async () => {
    const { provider, h, dial } = await setup();
    const legacy = "af".repeat(32);
    dial.state.answer = () => ok({ killed: [], stopped: [legacy] });
    await expect(provider.kill(h, { tags: [legacy] }, signal())).rejects.toThrow(/tag.*UUIDv7/);
    await expect(provider.kill(h, { tags: [tag(), legacy] }, signal())).rejects.toThrow(
      /tag.*UUIDv7/,
    );
    expect(dial.ops()).toEqual(["create"]);
  });
  it("requires exact terminal receipts and never treats killed as stopped", async () => {
    const { provider, h, dial } = await setup();
    const tags = [tag(), tag(), tag()];
    dial.state.capacity = 1200;
    dial.state.answer = ({ args }) => ok({ killed: args.tags, stopped: [] });
    expect(await provider.kill(h, { tags }, signal())).toEqual({ killed: tags, stopped: [] });
    expect(dial.ops()).toEqual(["create", "kill", "kill", "kill"]);
    dial.state.answer = ({ args }) => ok({ killed: [], stopped: args.tags });
    for (let i = 0; i < 2; i++)
      expect(await provider.kill(h, { tags }, signal())).toEqual({ killed: [], stopped: tags });
    for (const reply of [
      { killed: [] },
      { killed: [tag()], stopped: [] },
      { killed: [], stopped: [tag()] },
      { killed: [], stopped: [tags[0], tags[0]] },
    ]) {
      dial.state.answer = () => ok(reply);
      await expect(provider.kill(h, { tags }, signal())).rejects.toThrow();
    }
    await expect(
      provider.kill(h, { tags: Array.from({ length: 1001 }, tag) }, signal()),
    ).rejects.toThrow();
  });
  it("waits for durable cancellation after the channel drops an aborted exec", async () => {
    const { provider, h, dial } = await setup();
    const ac = new AbortController();
    const req = request();
    dial.state.answer = ({ op, args }) => {
      if (op === "exec") {
        ac.abort();
        throw ac.signal.reason;
      }
      expect(args).toEqual({ tags: [req.tag] });
      return ok({ killed: [], stopped: [req.tag] });
    };
    expect(await provider.exec(h, req, ac.signal)).toMatchObject({
      exitCode: null,
      timedOut: false,
    });
    expect(dial.ops()).toEqual(["create", "exec", "kill"]);
  });
  it("keeps uncertain outcomes uncertain and rejects malformed results without a second dispatch", async () => {
    const { provider, h, dial } = await setup();
    for (const kind of ["invalid", "unknown"]) {
      dial.state.answer = () => ({ ok: false, error: { kind, message: "unknown result" } });
      await expect(provider.exec(h, request(), signal())).rejects.toBeInstanceOf(
        SandboxOperationOutcomeUnknownError,
      );
    }
    dial.state.answer = () => ok({ ...result, extra: 1 });
    await expect(provider.exec(h, request(), signal())).rejects.toThrow(/invalid answer/);
    expect(dial.ops()).toHaveLength(4);
  });
  it("requires exact service, placement and tree in stop receipts", async () => {
    const { provider, h, dial } = await setup();
    expect(provider).not.toHaveProperty("refreshDeadline");
    dial.state.answer = () => ok(tree);
    expect(await provider.stopTree?.(h, tree, signal())).toEqual(tree);
    for (const mismatch of [
      { service: "other.agents" },
      { placementId: "other" },
      { treeId: "other" },
    ]) {
      dial.state.answer = () => ok({ ...tree, ...mismatch });
      await expect(provider.stopTree?.(h, tree, signal())).rejects.toThrow();
    }
  });

  it.each([
    { orgId: "other" },
    { connectionId: "new" },
    { machineId: "replacement" },
    { consent: consentOf({ epoch: "new" }) },
  ])("rejects stop receipts after a holder change %o", async (change) => {
    const { provider, h, dial, connections } = await setup();
    const initial = connections.get(id);
    if (!initial) throw new Error("Missing connection");
    dial.state.answer = ({ op, args }) => {
      connections.set(id, { ...initial, ...change });
      return ok(op === "kill" ? { killed: [], stopped: args.tags } : tree);
    };
    await expect(provider.stopTree?.(h, tree, signal())).rejects.toThrow();
    connections.set(id, initial);
    await expect(provider.kill(h, { tags: [tag()] }, signal())).rejects.toThrow();
  });
  it("relays two ordered reductions across a stale hello and a lost second receipt", async () => {
    const { provider, connections, dial } = await setup();
    const ref = { orgId, deviceId: id, handle: null };
    const original = connections.get(id);
    if (!original) throw new Error("Missing connection");
    const stale = consentOf({ hostServices: true });
    const first = { epoch: stale.epoch, revision: 2, outsideSandbox: false } as const;
    const second = { epoch: stale.epoch, revision: 3, hostServices: false } as const;
    const result1 = { ...stale, ...first };
    const result2 = { ...result1, ...second };
    const send = (lower: typeof first | typeof second) =>
      provider.lowerCeiling?.(ref, lower, signal());
    connections.set(id, { ...original, consent: stale });
    dial.sent.length = 0;
    dial.state.answer = () => ok(result1);
    await expect(send(first)).resolves.toEqual(result1);
    dial.state.answer = () => {
      throw new DeviceOfflineError(id);
    };
    await expect(send(second)).rejects.toBeInstanceOf(DeviceOfflineError);
    expect(dial.ops()).toEqual(["lowerCeiling", "lowerCeiling"]);
    // The next socket still reports revision 1. The device has already completed both.
    connections.set(id, { ...original, connectionId: "retry", consent: stale });
    dial.state.answer = () => ok(result2);
    await expect(send(second)).resolves.toEqual(result2);
    expect(dial.sent.at(-1)).toMatchObject({
      expectedConnectionId: "retry",
      body: { op: "lowerCeiling", args: second },
    });
    expect(connections.get(id)?.consent).toEqual(stale);
  });

  it("accepts historical reduction receipts without overwriting newer local settings", async () => {
    const { provider, connections, dial } = await setup();
    const ref = { orgId, deviceId: id, handle: null };
    const original = connections.get(id);
    if (!original) throw new Error("Missing connection");
    const current = consentOf({ revision: 7, outsideSandbox: true, hostServices: false });
    connections.set(id, { ...original, consent: current });
    const lower = { epoch: current.epoch, revision: 2, outsideSandbox: false } as const;
    const historical = consentOf({ ...lower, hostServices: true });
    const send = () => provider.lowerCeiling?.(ref, lower, signal());
    dial.state.answer = () => ok(historical);
    await expect(send()).resolves.toEqual(historical);
    expect(connections.get(id)?.consent).toEqual(current);
    for (const result of [
      current,
      { ...historical, revision: 3 },
      { ...historical, epoch: "old" },
      { ...historical, outsideSandbox: true, hostServices: false },
      lower,
      { ...historical, extra: true },
    ]) {
      dial.state.answer = () => ok(result);
      await expect(send()).rejects.toThrow();
    }
    for (const changed of [
      { connectionId: "new" },
      { machineId: "replacement" },
      { consent: consentOf({ epoch: "other" }) },
    ]) {
      connections.set(id, { ...original, consent: current });
      dial.state.answer = () => {
        connections.set(id, { ...original, consent: current, ...changed });
        return ok(historical);
      };
      await expect(send()).rejects.toThrow();
    }
  });

  it("binds reductions to the enrolled organization and verifies the full resulting maxima", async () => {
    const { provider, h, dial } = await setup();
    const ref = { orgId, deviceId: id, handle: h };
    const lower = { epoch: "epoch-1", revision: 2, outsideSandbox: false } as const;
    const expected = consentOf(lower);
    await expect(
      provider.lowerCeiling?.({ ...ref, orgId: "other" }, lower, signal()),
    ).rejects.toThrow();
    expect(dial.ops()).toEqual(["create"]);
    dial.state.answer = () => ok(expected);
    expect(await provider.lowerCeiling?.(ref, lower, signal())).toEqual(expected);
    expect(dial.sent[1]?.body).toEqual({ op: "lowerCeiling", args: lower });
    for (const mismatch of [
      { epoch: "other" },
      { revision: 3 },
      { hostServices: true },
      { outsideSandbox: true },
    ]) {
      dial.state.answer = () => ok({ ...expected, ...mismatch });
      await expect(provider.lowerCeiling?.(ref, lower, signal())).rejects.toThrow();
    }
  });
});
