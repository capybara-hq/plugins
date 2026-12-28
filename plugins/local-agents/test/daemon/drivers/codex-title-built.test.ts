import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localAgentModeDigest, type ServiceAdmission } from "@capybara-hq/plugin-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { buildDaemon } from "../../../daemon/build.js";
import { type EventSink, rawRequest, reconnect, removeDir, startEventSink } from "../helpers.js";
import { type FakeMachine, fakeMachine, until } from "./helpers.js";

const service = mkdtempSync(join(tmpdir(), "cla-title-"));
beforeAll(async () => {
  await buildDaemon(join(service, "service"));
});
afterAll(() => removeDir(service));

let machine: FakeMachine;
let socketPath: string;
let sink: EventSink;
let daemon: ChildProcess;
beforeEach(async () => {
  machine = fakeMachine([]);
  symlinkSync(
    fileURLToPath(new URL("../../fixtures/bin/codex-title.mjs", import.meta.url)),
    join(machine.dir, "codex"),
  );
  socketPath = join(machine.dir, "sock");
  const stateDir = join(machine.dir, "state");
  sink = await startEventSink(machine.dir);
  daemon = spawn(process.execPath, [join(service, "service", "daemon.mjs")], {
    detached: true,
    stdio: "ignore",
    env: {
      ...machine.env,
      CAPYBARA_SERVICE_PLACEMENT: "placement",
      CAPYBARA_SERVICE_SOCKET: socketPath,
      CAPYBARA_SERVICE_STATE: stateDir,
      CAPYBARA_SERVICE_EVENT_SOCKET: sink.socketPath,
    },
  });
  await until(() => existsSync(socketPath) || daemon.exitCode !== null);
  expect(daemon.exitCode).toBeNull();
  reconnect({ socketPath, stateDir });
});
afterEach(async () => {
  if (daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  }
  await sink.close();
  machine.remove();
});

const work = {
  service: "local-agents.agents",
  placementId: "placement",
  treeId: "original",
} as const;
const conversationId = "example";
async function dispatch(text: string, messageId = "first", treeId: string = work.treeId) {
  const launch = messageId === "first";
  const admission: ServiceAdmission = {
    ...work,
    treeId,
    conversationId,
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    agent: "codex",
    initiator: "person",
    root: machine.dir,
    cwd: machine.dir,
    mode: "read-only",
    modeDigest: localAgentModeDigest("codex", "read-only"),
    action: { kind: launch || treeId !== work.treeId ? "launch" : "turn", messageId },
  };
  const req = launch
    ? { op: "start", kind: "codex", cwd: machine.dir }
    : { op: "send", interrupt: false };
  expect(
    await rawRequest(socketPath, { ...req, conversationId, text, messageId }, admission),
  ).toEqual({ ok: true });
}

function events(type: string) {
  return sink.bodies
    .filter((b) => b.conversationId === conversationId)
    .flatMap((b) => b.events ?? [])
    .filter((e) => e.type === type)
    .map((e) => e.payload);
}

async function settled(turnId = "first", treeId: string = work.treeId) {
  await sink.next(
    (b) =>
      b.conversationId === conversationId &&
      !!b.events?.some((e) => e.type === "external_turn" && e.payload.turnId === turnId),
  );
  const turns = events("external_turn").filter((t) => t.turnId === turnId);
  expect(turns).toMatchObject([{ turnId, treeId, state: "ended" }]);
  return turns[0];
}

it("attests exactly the assistant ID emitted after the streamed reply", async () => {
  await dispatch("stream");
  const terminal = await settled();
  const messages = events("external_message");
  expect(messages).toEqual([
    { role: "assistant", text: "OK_1", messageId: expect.stringMatching(/^[a-f0-9]{8}-msg_1$/) },
  ]);
  expect(terminal?.completedReply).toEqual({ messageIds: [messages[0]?.messageId] });
});

const splitTexts = ["x".repeat(65535), "🐾".repeat(16384), "🐾", "LATER"];

it("attests each UTF-8 fragment in order and excludes a later assistant message", async () => {
  await dispatch("split");
  const terminal = await settled();
  const messages = events("external_message");
  expect(messages.map((m) => m.text)).toEqual(splitTexts);
  expect(messages.every((m) => m.role === "assistant")).toBe(true);
  const ids = messages.slice(0, 3).map((m) => m.messageId);
  expect(ids).toEqual([expect.stringMatching(/^[a-f0-9]{8}-msg_1$/), `${ids[0]}-1`, `${ids[0]}-2`]);
  expect(terminal?.completedReply).toEqual({ messageIds: ids });
});

it.each([
  ["interrupted", ["OK_1"]],
  ["wrong echo", ["OK_1"]],
  ["foreign", ["OK_1"]],
  ["partial", ["OK_1"]],
  ["stale", ["OK_1"]],
  ["duplicate", ["OK_1", "OK_1"]],
  ["reordered", ["OK_1", "LATER"]],
  ["malformed", ["OK_1"]],
  ["collision", splitTexts],
] as const)("preserves delivery without evidence on %s", async (scenario, expected) => {
  await dispatch(scenario);
  expect(await settled()).not.toHaveProperty("completedReply");
  expect(events("external_message").map((m) => m.text)).toEqual(expected);
});

it("omits evidence from both turns when completion precedes the steer acknowledgment", async () => {
  await dispatch("steer");
  await sink.next((b) => !!b.events?.some((e) => e.type === "external_message"));
  await dispatch("late", "second");
  expect(await settled()).not.toHaveProperty("completedReply");
  expect(await settled("second")).not.toHaveProperty("completedReply");
  expect(events("external_message").map((m) => m.text)).toEqual(["OK_1"]);
});

it.each(["successor", "resume"])("never attests a successful %s", async (scenario) => {
  await dispatch("stream");
  await settled();
  const resume = scenario === "resume";
  if (resume)
    expect(await rawRequest(socketPath, undefined, { kind: "stopTree", ...work })).toEqual(work);
  const treeId = resume ? "replacement" : work.treeId;
  await dispatch("next", "second", treeId);
  expect(await settled("second", treeId)).not.toHaveProperty("completedReply");
  expect(events("external_message").map((m) => m.text)).toEqual([
    "OK_1",
    resume ? "RESUMED" : "OK_2",
  ]);
});
