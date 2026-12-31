import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  decodeLocalSessionReadReplyFrame,
  encodeLocalSessionReadRequestFrame,
  localAgentModeDigest,
} from "@capybara-hq/plugin-sdk";
import { expect, it, onTestFinished } from "vitest";
import { buildDaemon } from "../../daemon/build.js";
import { fakeMachine } from "./drivers/helpers.js";
import { rawRequest, reconnect, startEventSink, turnEnded } from "./helpers.js";

async function boot(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "read-"));
  const placementId = mode === "invalid" ? "invalid" : randomUUID();
  const revision = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("./read-channel-child.ts", import.meta.url)),
      dir,
      placementId,
      randomUUID(),
      mode,
      revision,
    ],
    { env: {}, stdio: ["ignore", "ignore", "inherit", "pipe", "pipe", "pipe", "ipc"] },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const message = () =>
    Promise.race([
      once(child, "message"),
      exited.then(([code]) => {
        throw Error(`child exited ${code}`);
      }),
    ]);
  const life = child.stdio[3] as Socket;
  const socket = child.stdio.at(5);
  if (!(socket instanceof Socket)) throw Error("missing read socket");
  const started = message();
  if (mode !== "enabled" && mode !== "malformed") socket.write("Z");
  life.write("G");
  const [identity] = await started;
  async function stop() {
    const result = message();
    life.end();
    const [stats] = await result;
    child.send("done");
    expect(await exited).toEqual([0, null]);
    return stats;
  }
  const exchange = (value: unknown) => exchangeFrame(socket, value);
  return { child, message, identity, revision, stop, exchange, socket, placementId };
}

it.each(["legacy", "mutable", "configurable", "enumerable", "wrong", "getter", "invalid"])(
  "preserves unrelated descriptor for %s",
  async (mode) => {
    const s = await boot(mode);
    expect(await s.stop()).toEqual({ samples: 0, drivers: 0 });
  },
);

it("uses the committed pipe for a live owner catalog and rechecks without resampling", async () => {
  const s = await boot("enabled");
  const ready = {
    kind: "ready",
    placementId: s.placementId,
    launchId: randomUUID(),
    digest: `sha256:${"a".repeat(64)}`,
    readConnectionId: randomUUID(),
  };
  expect(await s.exchange(ready)).toEqual(ready);
  const read = {
    ...s.identity,
    ...ready,
    kind: "read",
    requestId: randomUUID(),
    method: "readLocalCommands",
    model: null,
    effort: null,
    turnId: null,
    expiresAt: Date.now() + 5000,
    remainingMs: 5000,
  };
  expect(await s.exchange({ ...read, accountId: "other", requestId: randomUUID() })).toMatchObject({
    revision: null,
    observation: { state: "unavailable" },
  });
  expect(await s.exchange(read)).toMatchObject({
    revision: s.revision,
    observation: { state: "reported", source: "claude", commands: [{ name: "help" }] },
  });
  expect(await s.exchange({ ...read, kind: "check", revision: s.revision })).toMatchObject({
    kind: "checked",
    current: true,
  });
  const closed = once(s.socket, "close");
  expect(await s.stop()).toEqual({ samples: 1, drivers: 1 });
  await closed;
});

it("keeps the original session usable after a malformed private frame", async () => {
  const f = await boot("malformed");
  const closed = once(f.socket, "close");
  f.socket.write(Buffer.alloc(4));
  await closed;
  const response = f.message();
  f.child.send("continue");
  expect((await response)[0]).toBe("continued");
  expect(await f.stop()).toEqual({ samples: 0, drivers: 1 });
});

async function exchangeFrame(socket: Socket, value: unknown) {
  const bytes = encodeLocalSessionReadRequestFrame(value, cap);
  if (!bytes) throw Error("invalid fixture");
  socket.write(bytes);
  let buf = Buffer.alloc(0);
  do {
    const [part] = await once(socket, "data");
    buf = Buffer.concat([buf, part]);
  } while (buf.length < 4 || buf.length < 4 + buf.readUInt32BE());
  return decodeLocalSessionReadReplyFrame(buf, cap);
}

it.each([true, false])(
  "checks bundled Claude command discovery with an input echo of %s",
  async (echo) => {
    const machine = fakeMachine(["claude"], {
      FAKE_LOCAL_COMMANDS: "1",
      ...(echo && { FAKE_ECHO: "1" }),
    });
    const { cwd, ready, socket, socketPath, sink, placementId } = await bundled(machine);
    const identity = {
      placementId,
      treeId: randomUUID(),
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      conversationId: "chat",
      agent: "claude",
      mode: "manual",
      modeDigest: localAgentModeDigest("claude", "manual"),
      cwd,
      root: cwd,
    };
    expect(
      await rawRequest(
        socketPath,
        { op: "start", kind: "claude", conversationId: "chat", cwd, text: "hello", messageId: "m" },
        {
          ...identity,
          service: "local-agents.agents",
          initiator: "person",
          action: { kind: "launch", messageId: "m" },
        },
      ),
    ).toEqual({ ok: true });
    await sink.next(turnEnded("chat"));
    const starts = () => machine.starts().filter((row) => row.argv.includes("--session-id"));
    expect(starts()).toHaveLength(1);
    const read = {
      ...ready,
      ...identity,
      kind: "read",
      requestId: randomUUID(),
      method: "readLocalCommands",
      turnId: null,
      model: null,
      effort: null,
      expiresAt: Date.now() + 5000,
      remainingMs: 5000,
    };
    const result = await exchangeFrame(socket, read);
    if (!echo) {
      expect(result).toMatchObject({
        kind: "result",
        revision: null,
        observation: { state: "unavailable" },
      });
      expect(starts()).toHaveLength(1);
      return;
    }
    expect(result).toMatchObject({
      kind: "result",
      observation: {
        state: "reported",
        source: "claude",
        commands: [{ name: "help" }, { name: "review" }],
      },
    });
    if (result?.kind !== "result") throw Error("missing result");
    expect(
      await exchangeFrame(socket, { ...read, kind: "check", revision: result.revision }),
    ).toMatchObject({ kind: "checked", current: true });
    expect(starts()).toHaveLength(1);
  },
);

async function bundled(machine: ReturnType<typeof fakeMachine>) {
  onTestFinished(() => machine.remove());
  const cwd = machine.dir;
  const build = join(cwd, "build");
  await buildDaemon(build);
  const stateDir = join(cwd, "state");
  const socketPath = join(cwd, "svc");
  const sink = await startEventSink(cwd);
  const placementId = randomUUID();
  const marker =
    'Object.defineProperty(globalThis,Symbol.for("capybara.localSessionReadV1"),{value:5});';
  const child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(marker)}`, join(build, "daemon.mjs")],
    {
      env: {
        ...machine.env,
        CAPYBARA_SERVICE_STATE: stateDir,
        CAPYBARA_SERVICE_SOCKET: socketPath,
        CAPYBARA_SERVICE_EVENT_SOCKET: sink.socketPath,
        CAPYBARA_SERVICE_PLACEMENT: placementId,
      },
      stdio: ["ignore", "ignore", "inherit", "ignore", "ignore", "pipe"],
    },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    await sink.close();
  });
  const socket = child.stdio.at(5);
  if (!(socket instanceof Socket)) throw Error("missing read socket");
  const ready = {
    kind: "ready",
    placementId,
    launchId: randomUUID(),
    readConnectionId: randomUUID(),
    digest: `sha256:${"a".repeat(64)}`,
  };
  expect(await exchangeFrame(socket, ready)).toEqual(ready);
  reconnect({ stateDir, socketPath });

  return { cwd, ready, socket, socketPath, sink, placementId };
}

it.each(["hello", "async question"])(
  "checks bundled Codex goal reads without implicit lookup on %s",
  async (text) => {
    const machine = fakeMachine(["codex"], { FAKE_CODEX_BANNER: "codex-cli 0.180.0-alpha.5.1" });
    const log = join(machine.dir, "methods");
    machine.env.FAKE_GOAL_LOG = log;
    const { cwd, ready, socket, socketPath, sink, placementId } = await bundled(machine);
    const messageId = randomUUID();
    const identity = {
      placementId,
      treeId: randomUUID(),
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      conversationId: "chat",
      agent: "codex",
      mode: "read-only",
      modeDigest: localAgentModeDigest("codex", "read-only"),
      cwd,
      root: cwd,
    };
    expect(
      await rawRequest(
        socketPath,
        { op: "start", kind: "codex", conversationId: "chat", cwd, text, messageId },
        {
          ...identity,
          service: "local-agents.agents",
          initiator: "person",
          action: { kind: "launch", messageId },
        },
      ),
    ).toEqual({ ok: true });
    if (text === "hello") await sink.next(turnEnded("chat"));
    else await sink.next((b) => !!b.events?.some((e) => e.type === "external_message"));
    const frame = {
      ...ready,
      ...identity,
      kind: "read",
      method: "readLocalCommands",
      turnId: text === "hello" ? null : messageId,
      model: null,
      effort: null,
      remainingMs: 5000,
      expiresAt: Date.now() + 5000,
    };
    const request = (patch: Record<string, unknown> = {}) => ({
      ...frame,
      ...patch,
      requestId: randomUUID(),
    });
    const goal = { method: "readLocalGoal" };
    for (const patch of [{ accountId: "wrong" }, { turnId: randomUUID() }, { model: "mismatch" }]) {
      expect(await exchangeFrame(socket, request({ ...goal, ...patch }))).toMatchObject({
        observation: { state: "unavailable" },
      });
    }
    expect(await exchangeFrame(socket, request())).toMatchObject({
      observation: { state: "unknown" },
    });
    expect(existsSync(log)).toBe(false);
    const get = request(goal);
    const result = await exchangeFrame(socket, get);
    expect(result).toMatchObject({ observation: { state: "absent" } });
    if (result?.kind !== "result") throw Error("missing read");
    const check = async (r: typeof get) =>
      expect(
        await exchangeFrame(socket, { ...r, kind: "check", revision: result.revision }),
      ).toMatchObject({ current: true });
    await check(get);
    const catalog = request();
    expect(await exchangeFrame(socket, catalog)).toMatchObject({
      revision: result.revision,
      observation: { state: "reported", controls: ["goal.read"] },
    });
    await check(catalog);
    expect(readFileSync(log, "utf8")).toBe("thread/goal/get\n");
  },
);
