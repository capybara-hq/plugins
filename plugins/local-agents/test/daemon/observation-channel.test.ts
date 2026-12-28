import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEVICE_SERVICE_ROLL_CHECK,
  decodeLocalObservationMachineFrame,
  encodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
  encodeServiceMessage,
  type LocalObservationMachineFrame,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import { rawRequest } from "./helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function boot(scenario: string) {
  const stateDir = mkdtempSync(join(tmpdir(), "channel-"));
  const placementId = scenario === "invalid" ? "not-a-placement" : randomUUID();
  const treeId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("./channel-child.ts", import.meta.url)),
      stateDir,
      placementId,
      treeId,
      scenario,
    ],
    {
      env: {},
      stdio:
        scenario === "legacy-ipc"
          ? ["ignore", "ignore", "inherit", "pipe", "ipc"]
          : ["ignore", "ignore", "inherit", "pipe", "pipe", "ipc"],
    },
  );
  const exited = once(child, "exit");
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    rmSync(stateDir, { recursive: true, force: true });
  });
  const life = child.stdio[3] as Socket;
  const channel = child.stdio[4] as Socket | null;
  const ready = once(child, "message");
  if (["legacy", "mutable", "invalid"].includes(scenario)) channel?.write("Z");
  life.write("G");
  const [{ socketPath }] = await Promise.race([
    ready,
    exited.then(([code]) => {
      throw Error(`fixture stopped ${code}`);
    }),
  ]);
  async function stop(waitForPeer?: Promise<unknown>) {
    const done = once(child, "message");
    life.end();
    const [result] = await done;
    await waitForPeer;
    child.send("exit");
    expect(await exited).toEqual([0, null]);
    return result;
  }
  return { channel, stop, placementId, treeId, socketPath };
}

async function launch(scenario: string) {
  const { channel: pipe, stop, placementId, treeId, socketPath } = await boot(scenario);
  if (!pipe) throw Error("missing observation socket");
  const channel = pipe;
  const replies: LocalObservationMachineFrame[] = [];
  const decoder = new ServiceMessageDecoder();
  channel.on("data", (chunk: Buffer) => {
    for (const frame of decoder.push(chunk))
      replies.push(decodeLocalObservationMachineFrame(frame, 8192));
  });
  const closed = once(channel, "close");
  const identity = { generation: 1, incarnation: randomUUID() };
  const registration = {
    ...identity,
    type: "register" as const,
    placementId,
    digest: `sha256:${"a".repeat(64)}`,
  };
  function register(id = placementId) {
    channel.write(
      encodeServiceMessage(
        encodeLocalObservationMachineFrame({ ...registration, placementId: id }, 8192),
      ),
    );
  }
  function challenge(id: string) {
    channel.write(
      encodeServiceMessage(
        encodeLocalObservationKernelFrame(
          { ...identity, type: "challenge", challenge: id, index: 0, total: 1, treeIds: [treeId] },
          8192,
        ),
      ),
    );
  }
  async function next() {
    while (!replies.length) await once(channel, "data");
    return replies.shift();
  }
  return {
    registration,
    identity,
    register,
    challenge,
    next,
    stop: () => stop(closed),
    channel,
    closed,
    treeId,
    socketPath,
  };
}

it.each(["legacy", "legacy-ipc", "mutable", "invalid"])(
  "leaves an unrelated inherited fd intact on %s launch",
  async (mode) => {
    const fixture = await boot(mode);
    expect(await fixture.stop()).toEqual({ samples: 0, probes: 0, drivers: 0 });
  },
);

it.each(["enabled", "disabled"])(
  "keeps new challenges separate on a surviving %s fixture",
  async (mode) => {
    const { register, next, challenge, registration, treeId, stop, identity } = await launch(mode);
    register();
    expect(await next()).toEqual(registration);
    const state = mode === "enabled" ? "running" : "withdrawn";
    const report = { type: "report", ...identity, seq: 1, rows: [{ treeId, state }] };
    const a = randomUUID();
    const b = randomUUID();
    const c = randomUUID();
    challenge(a);
    expect(await next()).toEqual({ ...report, challenge: a });
    challenge(b);
    challenge(a);
    challenge(c);
    expect(await next()).toEqual({ ...report, challenge: b });
    expect(await next()).toEqual({ ...report, challenge: c });
    expect(await stop()).toEqual({ samples: mode === "enabled" ? 3 : 0, probes: 0, drivers: 1 });
  },
);

it("withdraws the selected tree over the inherited channel on stop without a new challenge", async () => {
  const { register, next, challenge, registration, treeId, stop, socketPath } =
    await launch("updates");
  register();
  expect(await next()).toEqual(registration);
  const id = randomUUID();
  challenge(id);
  expect(await next()).toMatchObject({
    challenge: id,
    seq: 1,
    rows: [{ treeId, state: "running" }],
  });
  const work = { placementId: registration.placementId, service: "local-agents.agents", treeId };
  expect(await rawRequest(socketPath, undefined, { kind: "stopTree", ...work })).toEqual(work);
  expect(await next()).toMatchObject({
    challenge: id,
    seq: 2,
    rows: [{ treeId, state: "withdrawn" }],
  });
  expect(await stop()).toEqual({ samples: 1, probes: 0, drivers: 1 });
});

it.each(["wrong placement", "lost channel"])(
  "keeps the daemon available after %s",
  async (mode) => {
    const { register, channel, closed, socketPath, stop } = await launch("empty");
    if (mode === "wrong placement") register(randomUUID());
    else channel.end();
    await closed;
    expect(await rawRequest(socketPath, DEVICE_SERVICE_ROLL_CHECK)).toEqual({ busy: false });
    expect(await stop()).toEqual({ samples: 0, probes: 0, drivers: 0 });
  },
);
