import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  killTree,
  processRecordForTests,
  reapRecorded,
  recordProcess,
  spawnAgent,
} from "../../../daemon/drivers/process.js";
import { alive, until } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-gate-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("exits on gate EOF if the daemon crashes before recording the group", async () => {
  const script = new URL("../../../daemon/drivers/process.ts", import.meta.url).href;
  const marker = join(dir, "ran");
  const owner = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
 import {spawnAgent} from ${JSON.stringify(script)};
 import {writeFileSync} from "node:fs";
 spawnAgent(process.execPath,["-e","require('fs').writeFileSync(process.argv[1],'ran')",process.argv[1]],{cwd:process.cwd(),env:{}},child=>{
   writeFileSync(process.argv[2],String(child.pid));
   process.kill(process.pid,"SIGKILL");
 });
 `,
      marker,
      join(dir, "pid"),
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  expect((await once(owner, "exit"))[1]).toBe("SIGKILL");
  const gate = Number(readFileSync(join(dir, "pid"), "utf8"));
  await until(() => !alive(gate));
  expect(existsSync(marker)).toBe(false);
});

it("passes quoted arguments literally, leaving stdin available after durable recording", async () => {
  const arg = "a b ' \" $HOME `echo abc`";
  const marker = join(dir, "args");
  const proc = spawnAgent(
    process.execPath,
    [
      "-e",
      "process.stdin.once('data',b=>require('fs').writeFileSync(process.argv[1],JSON.stringify([process.argv[2],String(b)])))",
      marker,
      arg,
    ],
    { cwd: dir, env: {} },
    (child) => {
      recordProcess(child, () => {
        expect(existsSync(marker)).toBe(false);
      });
    },
  );
  try {
    proc.stdin.end("protocol");
    await once(proc, "exit");
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual([arg, "protocol"]);
  } finally {
    await killTree(proc);
  }
});

it.each(["stop", "exit hook"] as const)(
  "ends a reparented group member that escaped the sample on %s",
  async (method) => {
    const file = join(dir, "pid");
    const proc = spawnAgent(
      process.execPath,
      [
        "-e",
        `
 const {spawnSync}=require("node:child_process");
 const result=spawnSync(process.execPath,["-e","const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});console.log(c.pid);c.unref()"]);
 require("node:fs").writeFileSync(process.argv[1],result.stdout);
 setTimeout(()=>{},30000);
 `,
        file,
      ],
      { cwd: dir, env: {} },
      (child) => recordProcess(child, () => {}),
    );
    try {
      await until(() => existsSync(file) && Number(readFileSync(file, "utf8")) > 1);
      const orphan = Number(readFileSync(file, "utf8"));
      expect(alive(orphan)).toBe(true);
      if (method === "stop") await killTree(proc);
      else processRecordForTests.exitHook();
      await until(() => !alive(orphan));
    } finally {
      await killTree(proc);
    }
  },
);

it("reports EPERM as an unconfirmed exit and does not spin", async () => {
  const p = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  const pid = p.pid;
  if (!pid) throw Error("Missing pid");
  const start = await processRecordForTests.startOf(pid);
  if (!start) throw Error("Missing birth time");
  const original = process.kill;
  const spy = vi.spyOn(process, "kill").mockImplementation((id, sig) => {
    if (id === pid) throw Object.assign(Error("refused"), { code: "EPERM" });
    return original(id, sig);
  });
  try {
    await expect(reapRecorded([[pid, start]])).rejects.toThrow(/signal refused/);
    expect(spy.mock.calls.filter(([id]) => id === pid)).toHaveLength(1);
  } finally {
    spy.mockRestore();
    await reapRecorded([[pid, start]]);
  }
});

it("isolates the gate from shell hooks while preserving the CLI environment", async () => {
  const marker = join(dir, "hooks");
  const env = {
    ENV: "/tmp/ignored $ENV",
    BASH_ENV: "/tmp/ignored ' file",
    "BASH_FUNC_read%%": "() { exit 99; }",
    "BASH_FUNC_[%%": "() { exit 98; }",
  };
  const child = spawnAgent(
    process.execPath,
    ["-e", "require('fs').writeFileSync(process.argv[1],JSON.stringify(process.env))", marker],
    { cwd: dir, env },
    (c) => recordProcess(c, () => {}),
  );
  try {
    expect((await once(child, "exit"))[0]).toBe(0);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject(env);
  } finally {
    await killTree(child);
  }
});

it("rejects assignment-like CLI paths before the environment restore can consume them", () => {
  const record = vi.fn();
  expect(() =>
    spawnAgent(
      join(dir, "cli=name"),
      [process.execPath],
      { cwd: dir, env: { ENV: "unused" } },
      record,
    ),
  ).toThrow(/equals sign/);
  expect(record).not.toHaveBeenCalled();
});
