import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServiceAdmission } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import { processRecordForTests, reapRecorded } from "../../daemon/drivers/process.js";
import { RealRegistry } from "../../daemon/drivers/registry.js";
import { TreeStore } from "../../daemon/trees.js";
import { alive, type FakeMachine, fakeMachine, until } from "./drivers/helpers.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon } from "./helpers.js";

const work = { service: "local-agents.agents", placementId: "p", treeId: "t" } as const;
const stop = { kind: "stopTree", ...work };
const deadline = (revision: number) => ({
  revision,
  lineageId: "l",
  expiresAt: Date.now() + revision * 60000,
  remainingMs: revision * 60000,
});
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
  deadline: deadline(1),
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

async function launch() {
  const m = fakeMachine(["claude"]);
  fixture = m;
  const file = join(m.dir, "child.pid");
  m.env.FAKE_CHILD_PID_FILE = file;
  const d = await startTestDaemon({ registry: new RealRegistry({ env: m.env, home: m.dir }) });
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

it("renews the same PID, drops queued work on revoke and echoes only after descendants exit", async () => {
  const { d, m, child, leader, record, queue, turn } = await launch();
  const refresh = { kind: "refreshDeadline", work, deadline: deadline(2) };
  expect(await rawRequest(d.socketPath, undefined, refresh)).toEqual({
    work,
    lineageId: "l",
    revision: 2,
  });
  expect(record().processes[0]?.[0]).toBe(leader);
  expect(alive(leader)).toBe(true);
  expect(await Promise.all([1, 2].map(() => rawRequest(d.socketPath, undefined, stop)))).toEqual([
    work,
    work,
  ]);
  expect(record().stopped).toBe(true);
  expect(alive(child)).toBe(false);
  expect(alive(leader)).toBe(false);
  expect(await rawRequest(d.socketPath, queue, turn)).toMatchObject({ ok: false });
  expect(await rawRequest(d.socketPath, '{"capybara":"roll-check"}')).toEqual({ busy: false });
  expect(m.starts()).toHaveLength(1);
});

it("does not lazily start a queued turn when the process exits", async () => {
  const { d, m, leader, child, record, queue, turn } = await launch();
  expect(await processRecordForTests.startOf(leader)).toBe(record().processes[0]?.[1]);
  process.kill(leader, "SIGKILL");
  await until(() => record().stopped && record().processes.length === 0);
  expect(alive(child)).toBe(false);
  expect(await rawRequest(d.socketPath, queue, turn)).toMatchObject({ ok: false });
  expect(m.starts()).toHaveLength(1);
});

it("reconciles a reparented descendant before listening after a daemon restart", async () => {
  const m = fakeMachine([]);
  fixture = m;
  const stateDir = join(m.dir, "state");
  const trees = new TreeStore(stateDir);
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
