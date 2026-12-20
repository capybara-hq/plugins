import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDaemon } from "../../../daemon/build.js";
import {
  killTree,
  processRecordForTests as rec,
  runCommand,
  spawnAgent,
} from "../../../daemon/drivers/process.js";
import { admittedRequest, reconnect, startEventSink, startTestDaemon } from "../helpers.js";
import { alive, type FakeMachine, fakeMachine, until } from "./helpers.js";

let machine: FakeMachine | undefined;
let daemon: ChildProcess | undefined;
let outDir: string | undefined;

afterEach(() => {
  if (daemon?.pid !== undefined && daemon.exitCode === null && daemon.signalCode === null) {
    try {
      process.kill(-daemon.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  machine?.remove();
  if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
});

describe("the daemon as the device runs it", () => {
  it("ends the private agent group on daemon SIGKILL before any recovery", async () => {
    outDir = mkdtempSync(join(tmpdir(), "cla-svc-"));
    await buildDaemon(join(outDir, "service"));
    machine = fakeMachine(["claude"]);
    const pidFile = join(machine.dir, "child.pid");
    const socketPath = join(outDir, "sock");
    // the device starts a host service as the leader of its own process group
    daemon = spawn(process.execPath, [join(outDir, "service", "daemon.mjs")], {
      detached: true,
      stdio: "ignore",
      env: {
        ...machine.env,
        FAKE_CHILD_PID_FILE: pidFile,
        CAPYBARA_SERVICE_PLACEMENT: "placement",
        CAPYBARA_SERVICE_SOCKET: socketPath,
        CAPYBARA_SERVICE_STATE: join(outDir, "state"),
      },
    });
    await until(() => existsSync(socketPath));
    reconnect({ socketPath, stateDir: join(outDir, "state") });
    expect(
      await admittedRequest(socketPath, {
        op: "start",
        conversationId: "k1",
        kind: "claude",
        cwd: machine.dir,
        text: "hold",
        messageId: "k1-m1",
      }),
    ).toEqual({ ok: true });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    const trees = join(outDir, "state", "trees");
    const record = readdirSync(trees).find((name) => name.endsWith(".json"));
    if (!record) throw Error("Missing tree record");
    const leader = JSON.parse(readFileSync(join(trees, record), "utf8")).group.pgid;
    expect(alive(leader)).toBe(true);

    // the device's last step: SIGKILL to the group (no handler of the daemon runs)
    process.kill(-(daemon.pid as number), "SIGKILL");
    await until(() => daemon?.signalCode === "SIGKILL");
    await vi.waitFor(() => expect([alive(leader), alive(child)]).toEqual([false, false]), {
      timeout: 5000,
    });
    const replacement = await startTestDaemon({ stateDir: join(outDir, "state") });
    try {
      expect(alive(child)).toBe(false);
    } finally {
      await replacement.stop();
    }
  });
});

describe("what an exited probe leaves behind", () => {
  it("a probe's child that outlives it is ended once the probe returns", async () => {
    outDir = mkdtempSync(join(tmpdir(), "cla-orphan-"));
    const pidFile = join(outDir, "orphan.pid");
    const release = join(outDir, "release");
    // the probe starts a child that does not hold its pipes, then exits on its own
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const c = spawn("sleep", ["30"], { stdio: "ignore" });',
      `fs.watch(${JSON.stringify(outDir)}, () => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
    ].join("\n");
    const probe = runCommand(process.execPath, ["-e", script], {
      env: { PATH: process.env.PATH },
      cwd: outDir,
      timeoutMs: 10_000,
    });
    // A fixed delay can expire before the first process snapshot on a busy worker.
    await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 1);
    const orphan = Number(readFileSync(pidFile, "utf8"));
    expect(alive(orphan)).toBe(true);
    await rec.recordNow();
    writeFileSync(release, "");
    expect((await probe).code).toBe(0);
    await until(() => !alive(orphan));
  });
});

describe("only processes proven to be an agent's descendants are signalled", () => {
  const strays: number[] = [];
  afterEach(() => {
    for (const p of strays.splice(0))
      try {
        process.kill(p, "SIGKILL");
      } catch {
        // gone
      }
  });

  /** A process that is no descendant of any agent, orphaned to launchd like a leftover. */
  const unrelated = async (): Promise<number> => {
    const sh = spawn("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    sh.stdout.on("data", (c: Buffer) => {
      out += c.toString();
    });
    await new Promise((r) => sh.once("close", r));
    const pid = Number(out.trim());
    strays.push(pid);
    // A recording pass already in flight took its listing before this process existed, and would
    // drop whatever the test records for it when it lands: let it end first. Every pass after it
    // lists the process.
    await rec.recordNow();
    return pid;
  };
  const agent = () =>
    spawnAgent(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
    });
  const REUSED = "Thu Jan 1 00:00:00 1970";

  it("a stop never signals a recorded pid whose start time is another process's", async () => {
    const stray = await unrelated();
    const a = agent();
    await until(() => a.pid !== undefined);
    // the record says this pid was the agent's child, but under an earlier start time: reused
    rec.record(a, stray, REUSED);
    await killTree(a, 100);
    expect(alive(stray)).toBe(true);
    // the control: the same pid recorded with its own start time is signalled
    const b = agent();
    await until(() => b.pid !== undefined);
    rec.record(b, stray, (await rec.startOf(stray)) as string);
    await killTree(b, 100);
    await until(() => !alive(stray));
  });

  it("the exit hook never signals a reused pid either", async () => {
    const stray = await unrelated();
    const a = agent();
    await until(() => a.pid !== undefined);
    rec.record(a, stray, REUSED);
    rec.exitHook();
    await until(() => a.exitCode !== null || a.signalCode !== null);
    expect(alive(stray)).toBe(true);
  });

  it("a recording pass drops pids that are gone or started anew", async () => {
    const a = agent();
    await until(() => a.pid !== undefined);
    const stray = await unrelated();
    const start = (await rec.startOf(stray)) as string;
    rec.record(a, stray, start);
    rec.record(a, 999_999, start);
    rec.record(a, process.pid, REUSED);
    await rec.recordNow();
    const kept = rec.recorded(a);
    expect(kept.has(999_999)).toBe(false);
    expect(kept.has(process.pid)).toBe(false);
    expect(kept.get(stray)).toBe(start);
    process.kill(stray, "SIGKILL");
    await until(() => !alive(stray));
    await rec.recordNow();
    expect(rec.recorded(a).has(stray)).toBe(false);
    await killTree(a, 100);
  });
});

it("reports one detection through the service event socket without a request", async () => {
  outDir = mkdtempSync(join(tmpdir(), "cla-detect-"));
  await buildDaemon(join(outDir, "service"));
  machine = fakeMachine([]);
  const sink = await startEventSink(outDir);
  try {
    daemon = spawn(process.execPath, [join(outDir, "service", "daemon.mjs")], {
      detached: true,
      stdio: "ignore",
      env: {
        ...machine.env,
        CAPYBARA_SERVICE_PLACEMENT: "placement",
        CAPYBARA_SERVICE_SOCKET: join(outDir, "sock"),
        CAPYBARA_SERVICE_STATE: join(outDir, "state"),
        CAPYBARA_SERVICE_EVENT_SOCKET: sink.socketPath,
      },
    });
    await vi.waitFor(() => expect(sink.bodies.filter((b) => "detect" in b)).toHaveLength(1), {
      timeout: 3000,
    });
  } finally {
    await sink.close();
  }
});
