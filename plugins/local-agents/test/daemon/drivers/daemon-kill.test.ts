import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDaemon } from "../../../daemon/build.js";
import { runCommand } from "../../../daemon/drivers/process.js";
import { rawRequest } from "../helpers.js";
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
  it("a SIGKILL of the daemon's process group ends every agent it started", async () => {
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
        CAPYBARA_SERVICE_SOCKET: socketPath,
        CAPYBARA_SERVICE_STATE: join(outDir, "state"),
      },
    });
    await until(() => existsSync(socketPath));
    expect(
      await rawRequest(socketPath, {
        op: "start",
        conversationId: "k1",
        kind: "claude",
        cwd: null,
        text: "hold",
        messageId: "k1-m1",
      }),
    ).toEqual({ ok: true });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);

    // the device's last step: SIGKILL to the group (no handler of the daemon runs)
    process.kill(-(daemon.pid as number), "SIGKILL");
    await until(() => !alive(child));
  });
});

describe("what an exited probe leaves behind", () => {
  it("a probe's child that outlives it is ended once the probe returns", async () => {
    outDir = mkdtempSync(join(tmpdir(), "cla-orphan-"));
    const pidFile = join(outDir, "orphan.pid");
    // the probe starts a child that does not hold its pipes, then exits on its own
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const c = spawn("sleep", ["30"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      "setTimeout(() => process.exit(0), 1500);",
    ].join("\n");
    const r = await runCommand(process.execPath, ["-e", script], {
      env: { PATH: process.env.PATH },
      cwd: outDir,
      timeoutMs: 10_000,
    });
    expect(r.code).toBe(0);
    const orphan = Number(readFileSync(pidFile, "utf8"));
    await until(() => !alive(orphan));
  });
});
