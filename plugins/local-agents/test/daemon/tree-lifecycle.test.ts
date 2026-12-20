import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  localAgentModeDigest,
  parseExternalEvents,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { processRecordForTests, reapRecorded } from "../../daemon/drivers/process.js";
import { RealRegistry } from "../../daemon/drivers/registry.js";
import { SessionStore } from "../../daemon/sessions.js";
import { TreeStore } from "../../daemon/trees.js";
import { alive, type FakeMachine, fakeMachine, until } from "./drivers/helpers.js";
import { rawRequest, reconnect, removeDir, startTestDaemon, type TestDaemon } from "./helpers.js";

// These fixtures exercise delegated trees with fake binaries. Simulate only
// version verification. Production eligibility is covered in modes.test.ts.
vi.mock("../../daemon/drivers/version.js", async (original) => ({
  ...(await original<typeof import("../../daemon/drivers/version.js")>()),
  versionWarning: () => undefined,
}));

const work = { service: "local-agents.agents", placementId: "placement", treeId: "t" } as const;
const stop = { kind: "stopTree", ...work };
function expectTurns(d: TestDaemon, expected: [string, "failed" | "ended", string?][]) {
  const turns = d.events.bodies
    .flatMap((b) => b.events ?? [])
    .filter((e) => e.type === "external_turn");
  expect(
    turns.map(({ payload: { treeId, turnId, state } }) => ({ treeId, turnId, state })),
  ).toEqual(expected.map(([turnId, state, treeId = work.treeId]) => ({ treeId, turnId, state })));
  expect(parseExternalEvents(turns)).toEqual(turns);
}
const admission = (cwd: string): ServiceAdmission => ({
  ...work,
  orgId: "org",
  accountId: "account",
  deviceId: "device",
  conversationId: "c",
  agent: "claude",
  initiator: "agent",
  root: cwd,
  cwd,
  mode: "manual",
  action: { kind: "launch", messageId: "first" },
  modeDigest: localAgentModeDigest("claude", "manual"),
});
let daemon: TestDaemon | undefined;
let fixture: FakeMachine | undefined;
afterEach(async () => {
  if (daemon) {
    await daemon.stop();
    removeDir(daemon.stateDir);
    daemon = undefined;
  }
  fixture?.remove();
  fixture = undefined;
});

async function launch(ignoreInterrupt = false) {
  const m = fakeMachine(["claude"]);
  fixture = m;
  const file = join(m.dir, "child.pid");
  m.env.FAKE_CHILD_PID_FILE = file;
  if (ignoreInterrupt) m.env.FAKE_IGNORE_INTERRUPT = "1";
  const d = await startTestDaemon({
    registry: new RealRegistry({ env: m.env, home: m.dir, timeoutScale: 0.05 }),
  });
  daemon = d;
  const a = admission(m.dir);
  const start = {
    op: "start",
    kind: a.agent,
    mode: a.mode,
    cwd: a.cwd,
    conversationId: "c",
    text: "hold",
    messageId: "first",
  };
  expect(await rawRequest(d.socketPath, start, a)).toEqual({ ok: true });
  await until(() => existsSync(file) && !!readFileSync(file, "utf8"));
  const child = Number(readFileSync(file, "utf8"));
  await processRecordForTests.recordNow();
  const dir = join(d.stateDir, "trees");
  const record = () =>
    JSON.parse(readFileSync(join(dir, readdirSync(dir)[0] as string), "utf8")) as {
      processes: [number, string][];
      stopped: boolean;
    };
  const leader = record().processes[0]?.[0];
  if (!leader) throw Error("Missing recorded agent.");
  expect(record().processes.map(([pid]) => pid)).toContain(child);
  const queue = {
    op: "send",
    conversationId: "c",
    messageId: "second",
    text: "queued",
    interrupt: false,
  };
  const turn = { ...a, action: { kind: "turn", messageId: "second" } };
  expect(await rawRequest(d.socketPath, queue, turn)).toEqual({ ok: true });
  return { d, m, child, leader, record, queue, turn };
}

it("keeps the same PID, drops queued work on revoke and echoes only after descendants exit", async () => {
  const { d, m, child, leader, record, queue, turn } = await launch();
  expect(record()).not.toHaveProperty("deadline");
  expect(record().processes[0]?.[0]).toBe(leader);
  expect(alive(leader)).toBe(true);
  const third = {
    ...turn,
    action: { kind: "turn", messageId: "third" },
  };
  expect(await rawRequest(d.socketPath, { ...queue, messageId: "third" }, third)).toEqual({
    ok: true,
  });
  expect(await Promise.all([1, 2].map(() => rawRequest(d.socketPath, undefined, stop)))).toEqual([
    work,
    work,
  ]);
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  expectTurns(d, [
    ["first", "failed"],
    ["second", "failed"],
    ["third", "failed"],
  ]);
  expect(
    d.events.bodies
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_turn")
      .map((e) => e.payload.code),
  ).toEqual(["stopped", "stopped", "stopped"]);
  expect(record().stopped).toBe(true);
  expect(alive(child)).toBe(false);
  expect(alive(leader)).toBe(false);
  expect(await rawRequest(d.socketPath, queue, turn)).toMatchObject({ ok: false });
  expect(await rawRequest(d.socketPath, '{"capybara":"roll-check"}')).toEqual({ busy: false });
  expect(m.starts()).toHaveLength(1);
});

it("reports a deliberate stop for both an active and a queued message", async () => {
  const { d } = await launch();
  expect(await rawRequest(d.socketPath, { op: "stop", conversationId: "c" })).toEqual({ ok: true });
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  const turns = d.events.bodies
    .flatMap((b) => b.events ?? [])
    .filter((e) => e.type === "external_turn");
  expect(turns.map((e) => [e.payload.turnId, e.payload.code])).toEqual([
    ["first", "stopped"],
    ["second", "stopped"],
  ]);
});

it("does not lazily start a queued turn when the process exits", async () => {
  const { d, m, leader, child, record, queue, turn } = await launch();
  expect(await processRecordForTests.startOf(leader)).toBe(record().processes[0]?.[1]);
  process.kill(leader, "SIGKILL");
  await until(() => record().stopped && record().processes.length === 0);
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  const events = d.events.bodies.flatMap((b) => b.events ?? []);
  expectTurns(d, [
    ["first", "failed"],
    ["second", "failed"],
  ]);
  expect(events.filter((e) => e.type === "external_turn").map((e) => e.payload.code)).toEqual([
    "process_exited",
    "process_exited",
  ]);
  expect(events.filter((e) => e.type === "tree_ended")).toEqual([
    { type: "tree_ended", payload: { ...work, reason: "failed" } },
  ]);
  expect(alive(child)).toBe(false);
  expect(await rawRequest(d.socketPath, queue, turn)).toMatchObject({ ok: false });
  expect(m.starts()).toHaveLength(1);
});

it("reconciles a reparented descendant before listening after a daemon restart", async () => {
  const m = fakeMachine([]);
  fixture = m;
  const stateDir = join(m.dir, "state");
  const trees = new TreeStore(stateDir, work.placementId);
  const a = admission(m.dir);
  trees.claim(a);
  const parent = spawn(
    process.execPath,
    [
      "-e",
      `
 const child=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:"ignore"});
 console.log(child.pid);
 process.stdin.once("data",()=>process.exit());
 `,
    ],
    { cwd: m.dir, env: m.env },
  );
  const [line] = await once(parent.stdout, "data");
  const child = Number(line);
  const start = await processRecordForTests.startOf(child);
  if (!start) throw Error("Child has no birth time");
  trees.update(a, { processes: [[child, start]] });
  parent.stdin.write("exit");
  await once(parent, "exit");
  try {
    expect(alive(child)).toBe(true);
    daemon = await startTestDaemon({ stateDir });
    expect(alive(child)).toBe(false);
    expect(await rawRequest(daemon.socketPath, undefined, stop)).toEqual(work);
    expect(() => trees.claim(a)).toThrow();
  } finally {
    await reapRecorded([[child, start]]);
  }
});

it("rejects the interrupt on timeout and fails every outstanding turn once", async () => {
  const { d, turn, queue, leader, child } = await launch(true);
  const a = { ...turn, action: { kind: "turn", messageId: "interrupt" } };
  const response = await rawRequest(
    d.socketPath,
    { ...queue, messageId: "interrupt", interrupt: true },
    a,
  );
  expect(response).toMatchObject({ ok: false, reported: true });
  expect(response).not.toHaveProperty("code");
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  expect(alive(leader) || alive(child)).toBe(false);
  const events = d.events.bodies.flatMap((b) => b.events ?? []);
  expectTurns(d, [
    ["first", "ended"],
    ["second", "failed"],
    ["interrupt", "failed"],
  ]);
  expect(
    events
      .filter((e) => e.type === "external_turn" && e.payload.state === "failed")
      .map((e) => e.payload.code),
  ).toEqual(["process_exited", "process_exited"]);
  expect(events.filter((e) => e.type === "tree_ended")).toEqual([
    { type: "tree_ended", payload: { ...work, reason: "interrupted" } },
  ]);
});

it("delivers an admitted queued turn on the same connection and emits no terminal event on idle", async () => {
  const { d, leader, turn, queue } = await launch();
  const a = { ...turn, action: { kind: "turn", messageId: "interrupt" } };
  expect(
    await rawRequest(
      d.socketPath,
      { ...queue, messageId: "interrupt", text: "interrupt", interrupt: true },
      a,
    ),
  ).toEqual({ ok: true });
  await d.events.next((b) => b.state === "idle");
  const events = d.events.bodies.flatMap((b) => b.events ?? []);
  expectTurns(d, [
    ["first", "ended"],
    ["interrupt", "ended"],
    ["second", "ended"],
  ]);
  expect(events.some((e) => e.payload.text === "echo: queued")).toBe(true);
  expect(events.some((e) => e.type === "tree_ended")).toBe(false);
  expect(alive(leader)).toBe(true);
  await rawRequest(d.socketPath, undefined, stop);
  await rawRequest(d.socketPath, undefined, stop);
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  expect(
    d.events.bodies.flatMap((b) => b.events ?? []).filter((e) => e.type === "tree_ended"),
  ).toHaveLength(1);
});

it.each([
  ["agy", "default"],
  ["codex", "read-only"],
  ["claude", "manual"],
] as const)(
  "records a private %s group before CLI execution and reports a failed resume",
  async (agent, mode) => {
    const m = fakeMachine([agent]);
    fixture = m;
    const d = await startTestDaemon({ registry: new RealRegistry({ env: m.env, home: m.dir }) });
    daemon = d;
    const a = { ...admission(m.dir), agent, mode, modeDigest: localAgentModeDigest(agent, mode) };
    const start = {
      op: "start",
      kind: agent,
      mode,
      cwd: m.dir,
      conversationId: "c",
      messageId: "first",
      text: "hello",
    };
    expect(await rawRequest(d.socketPath, start, a)).toEqual({ ok: true });
    await d.events.next((b) => b.state === "idle");
    const dir = join(d.stateDir, "trees");
    const journal = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0] as string), "utf8"));
    expect(journal.group).toEqual({
      pgid: journal.processes[0][0],
      start: journal.processes[0][1],
    });
    expect(journal.launching).toBe(false);
    expect(m.starts()).toHaveLength(1);
    expect(await rawRequest(d.socketPath, undefined, stop)).toEqual(work);
    writeFileSync(join(m.dir, "sessions.json"), "[]");
    const resume = { ...a, treeId: "new", action: { kind: "launch", messageId: "second" } };
    await rawRequest(
      d.socketPath,
      { op: "send", conversationId: "c", messageId: "second", text: "resume", interrupt: false },
      resume,
    );
    await d.events.next(
      (b) => !!b.events?.some((e) => e.type === "external_turn" && e.payload.state === "failed"),
    );
    const turns = d.events.bodies
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_turn");
    expectTurns(d, [
      ["first", "ended"],
      ["second", "failed", "new"],
    ]);
    if (agent === "claude") expect(turns[1]?.payload.diagnostic).toContain("No conversation found");
  },
);

async function waitingCodex(delegated = false) {
  const m = fakeMachine(["codex"]);
  fixture = m;
  const log = join(m.dir, "turns.jsonl");
  m.env.FAKE_TURNS = log;
  const d = await startTestDaemon({ registry: new RealRegistry({ env: m.env, home: m.dir }) });
  daemon = d;
  const a: ServiceAdmission = {
    ...admission(m.dir),
    agent: "codex",
    modeDigest: localAgentModeDigest("codex", delegated ? "read-only" : "full-access"),
    mode: delegated ? "read-only" : "full-access",
    initiator: delegated ? "agent" : "person",
  };
  const start = {
    op: "start",
    kind: a.agent,
    mode: a.mode,
    cwd: a.cwd,
    conversationId: "c",
    messageId: "first",
    text: "async question",
  };
  expect(await rawRequest(d.socketPath, start, a)).toEqual({ ok: true });
  await d.events.next((b) => !!b.events?.some((e) => e.payload.text === "Chinese or English?"));
  const send = (
    messageId: string,
    text: string,
    interrupt = false,
    initiator: "person" | "agent" = "person",
  ) =>
    rawRequest(
      d.socketPath,
      { op: "send", conversationId: "c", messageId, text, interrupt },
      { ...a, initiator, action: { kind: "turn", messageId } },
    );
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const meta = () =>
    JSON.parse(readFileSync(join(new SessionStore(d.stateDir).dir("c"), "meta.json"), "utf8"));
  const idle = async () => {
    await d.events.next((b) => b.state === "idle");
    expect(meta()).toMatchObject({ pendingTurns: [], running: false });
  };
  return { d, send, calls, idle };
}

it.each(["English", "late ack", "fail"])(
  "steers a reply into a sleeping Codex turn and settles each admission once (%s)",
  async (text) => {
    const { d, send, calls, idle } = await waitingCodex();
    expect(await send("answer", text)).toEqual({ ok: true });
    expect(calls().map((c) => c.method)).toEqual(["turn/start", "turn/steer"]);
    expect(calls()[1].params).toMatchObject({
      threadId: calls()[0].params.threadId,
      expectedTurnId: "turn_1",
      input: [{ type: "text", text }],
    });
    await idle();
    const state = text === "fail" ? "failed" : "ended";
    expectTurns(d, [
      ["first", state],
      ["answer", state],
    ]);
    expect(
      d.events.bodies
        .flatMap((b) => b.events ?? [])
        .filter((e) => e.payload.text === `received: ${text}`),
    ).toHaveLength(1);
  },
);

it("starts exactly once after Codex completes before refusing a steer", async () => {
  const { d, send, calls, idle } = await waitingCodex();
  expect(await send("answer", "race")).toEqual({ ok: true });
  await idle();
  expect(calls().map((c) => c.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
  expect(calls()[2].params.input[0].text).toBe("race");
  expectTurns(d, [
    ["first", "ended"],
    ["answer", "ended"],
  ]);
});

it("keeps refused input queued and ends accepted steers with the interrupted Codex turn", async () => {
  const { d, send, calls, idle } = await waitingCodex();
  for (const id of ["a", "b"]) expect(await send(id, "keep waiting")).toEqual({ ok: true });
  expect(await send("queued", "refuse")).toEqual({ ok: true });
  expect(await send("next", "new turn", true)).toEqual({ ok: true });
  await idle();
  expect(calls().map((c) => c.method)).toEqual([
    "turn/start",
    "turn/steer",
    "turn/steer",
    "turn/steer",
    "turn/interrupt",
    "turn/start",
    "turn/start",
  ]);
  expect(
    calls()
      .slice(-2)
      .map((c) => c.params.input[0].text),
  ).toEqual(["new turn", "refuse"]);
  expectTurns(d, [
    ["first", "ended"],
    ["a", "ended"],
    ["b", "ended"],
    ["next", "ended"],
    ["queued", "ended"],
  ]);
});

it("drops a queued turn from the previous connection and accepts a new steer", async () => {
  const { d, send, calls, idle } = await waitingCodex(true);
  expect(await send("queued", "agent", false, "agent")).toEqual({ ok: true });
  reconnect(d);
  expect(await send("owner", "English")).toEqual({ ok: true });
  await idle();
  expect(calls().map((c) => c.method)).toEqual(["turn/start", "turn/steer"]);
  expectTurns(d, [
    ["first", "ended"],
    ["owner", "ended"],
    ["queued", "failed"],
  ]);
});

it("queues agent work while a person can steer a delegated Codex turn", async () => {
  const { d, send, calls, idle } = await waitingCodex(true);
  expect(await send("queued", "agent", false, "agent")).toEqual({ ok: true });
  expect(calls().map((c) => c.method)).toEqual(["turn/start"]);
  expect(await send("owner", "English")).toEqual({ ok: true });
  await idle();
  expect(calls().map((c) => c.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
  expectTurns(d, [
    ["first", "ended"],
    ["owner", "ended"],
    ["queued", "ended"],
  ]);
});

it("does not replay input after an ambiguous steer result", async () => {
  const { d, send, calls, idle } = await waitingCodex();
  expect(await send("answer", "unknown")).toMatchObject({ ok: false, reported: true });
  expect(await send("next", "new turn", true)).toEqual({ ok: true });
  await idle();
  expect(calls().map((c) => c.method)).toEqual([
    "turn/start",
    "turn/steer",
    "turn/interrupt",
    "turn/start",
  ]);
  expectTurns(d, [
    ["answer", "failed"],
    ["first", "ended"],
    ["next", "ended"],
  ]);
});
