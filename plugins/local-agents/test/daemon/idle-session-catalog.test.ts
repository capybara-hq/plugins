import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { type LocalSessionReadRequest, localAgentModeDigest } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type { Driver, DriverSink } from "../../daemon/protocol.js";
import * as workspace from "../../daemon/workspace.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon, turnEnded } from "./helpers.js";

let d: TestDaemon;
afterEach(async () => {
  vi.restoreAllMocks();
  await d.stop();
  removeDir(d.stateDir);
});

async function setup(initiator: "agent" | "person" = "person") {
  const placementId = randomUUID();
  let emit!: DriverSink;
  const revision = randomUUID();
  const current = vi.fn(() => true);
  const idleCommands = vi.fn<NonNullable<Driver["idleCommands"]>>(() => ({
    revision,
    current,
    observation: { state: "reported", source: "claude", commands: [{ name: "help" }] },
  }));
  const driver: Driver = {
    observe: () => "idle",
    idleCommands,
    async start(opts) {
      opts.checkTurn?.();
      emit({ type: "session", sessionId: "native", cwd: opts.cwd }, opts.messageId);
    },
    async send() {
      throw Error("unexpected send");
    },
    async answer() {
      return false;
    },
    async stop() {},
    async resume() {
      throw Error("unexpected resume");
    },
  };
  const create = vi.fn((_kind: unknown, sink: DriverSink) => {
    emit = sink;
    return driver;
  });
  d = await startTestDaemon({
    placementId,
    registry: {
      create,
      async detect() {
        throw Error("unexpected scan");
      },
      async usage() {
        throw Error("unexpected usage");
      },
    },
  });
  const cwd = join(d.stateDir, "workspace");
  mkdirSync(cwd);
  const mode = initiator === "person" ? "manual" : "bypassPermissions";
  const identity = {
    placementId,
    treeId: randomUUID(),
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    conversationId: "chat",
    agent: "claude",
    mode,
    modeDigest: localAgentModeDigest("claude", mode),
    cwd,
    root: cwd,
  } as const;
  const query = {
    ...identity,
    kind: "read",
    method: "readLocalCommands",
    launchId: randomUUID(),
    readConnectionId: randomUUID(),
    requestId: randomUUID(),
    digest: `sha256:${"a".repeat(64)}`,
    turnId: null,
    model: null,
    effort: null,
    expiresAt: Date.now() + 30_000,
    remainingMs: 5000,
  } as const satisfies LocalSessionReadRequest;
  const controller = new AbortController();
  const read = (patch: Partial<typeof query> | Record<string, unknown> = {}) =>
    d.daemon.sessions.sessionRead({ ...query, ...patch }, controller.signal, () => 5000);
  const start = async () =>
    expect(
      await rawRequest(
        d.socketPath,
        { op: "start", conversationId: "chat", messageId: "m", kind: "claude", cwd, text: "hello" },
        {
          ...identity,
          service: "local-agents.agents",
          initiator,
          action: { kind: "launch", messageId: "m" },
        },
      ),
    ).toEqual({ ok: true });
  const finish = async () => {
    emit({ type: "turn", state: "ended" }, "m");
    await d.events.next(turnEnded("chat"));
  };
  return {
    emitAgain: () => emit({ type: "session", sessionId: "native", cwd }, "m"),
    cwd,
    create,
    read,
    start,
    finish,
    idleCommands,
    controller,
    current,
    revision,
  };
}

it("samples only the settled driver without launching, recovering or emitting activity", async () => {
  const s = await setup();
  expect(await s.read()).toBeUndefined();
  expect(s.create).not.toHaveBeenCalled();
  await s.start();
  expect(await s.read()).toBeUndefined();
  await s.finish();
  const before = structuredClone(d.events.bodies);
  const proof = await s.read();
  expect(proof?.revision).toBe(s.revision);
  expect(proof?.current()).toBe(true);
  expect(s.idleCommands).toHaveBeenCalledWith({
    sessionId: "native",
    agent: "claude",
    conversationId: "chat",
    cwd: s.cwd,
    mode: "manual",
    model: null,
    effort: null,
    turnId: null,
  });
  expect(s.create).toHaveBeenCalledTimes(1);
  expect(d.events.bodies).toEqual(before);
  s.current.mockReturnValue(false);
  expect(proof?.current()).toBe(false);
  expect(await s.read()).toBeUndefined();
});

it("rejects every mismatched admission field before calling the driver", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  for (const key of [
    "treeId",
    "placementId",
    "orgId",
    "accountId",
    "deviceId",
    "conversationId",
    "agent",
    "mode",
    "modeDigest",
    "root",
    "cwd",
    "model",
    "effort",
    "turnId",
    "method",
  ]) {
    expect(await s.read({ [key]: "other" }), key).toBeUndefined();
  }
  expect(s.idleCommands).not.toHaveBeenCalled();
  const proof = await s.read();
  expect(proof?.current()).toBe(true);
  d.daemon.sessions.invalidateDispatch();
  expect(proof?.current()).toBe(false);
  expect(await s.read()).toBeUndefined();
});

it("refuses missing or relinked directories and never creates them", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  const proof = await s.read();
  expect(proof?.current()).toBe(true);
  renameSync(s.cwd, `${s.cwd}-moved`);
  await expect(proof?.recheck?.()).rejects.toThrow();
  expect(await s.read()).toBeUndefined();
  expect(existsSync(s.cwd)).toBe(false);
  symlinkSync(`${s.cwd}-moved`, s.cwd);
  expect(await s.read()).toBeUndefined();
});

it("invalidates the issued proof immediately on abort", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  const proof = await s.read();
  expect(proof?.current()).toBe(true);
  s.controller.abort();
  expect(proof?.current()).toBe(false);
  expect(await s.read()).toBeUndefined();
});

it("never lends a delegated process to a person with matching identifiers", async () => {
  const s = await setup("agent");
  await s.start();
  await s.finish();
  expect(await s.read()).toBeUndefined();
  expect(s.idleCommands).not.toHaveBeenCalled();
});

it("fences equal driver events even during the asynchronous directory check", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  const proof = await s.read();
  expect(proof?.current()).toBe(true);
  const pending = s.read();
  s.emitAgain();
  expect(proof?.current()).toBe(false);
  expect(await pending).toBeUndefined();
  expect(s.idleCommands).toHaveBeenCalledOnce();
});

it("distinguishes unknown from an explicitly empty command list", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  s.idleCommands.mockReturnValueOnce({
    current: s.current,
    revision: null,
    observation: { state: "unknown" },
  });
  expect(await s.read()).toMatchObject({ revision: null, observation: { state: "unknown" } });
  s.idleCommands.mockReturnValueOnce({
    current: s.current,
    revision: s.revision,
    observation: { state: "reported", source: "claude", commands: [] },
  });
  expect(await s.read()).toMatchObject({
    revision: s.revision,
    observation: { state: "reported", commands: [] },
  });
});

it("keeps a stalled directory check bounded until its filesystem call settles", async () => {
  const s = await setup();
  await s.start();
  await s.finish();
  let finish!: (value: boolean) => void;
  const stalled = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const check = vi.spyOn(workspace, "stillAdmittedDirectory").mockReturnValueOnce(stalled);
  const first = s.read();
  const second = s.read();
  finish(true);
  expect(await first).toBeDefined();
  expect(await second).toBeUndefined();
  expect(check).toHaveBeenCalledOnce();
  expect(await s.read()).toBeDefined();
});
