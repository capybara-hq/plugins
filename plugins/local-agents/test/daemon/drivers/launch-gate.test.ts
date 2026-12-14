import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  killTree,
  processRecordForTests,
  reapRecorded,
  recordProcess,
  selectGroupHelper,
  spawnAgent,
  spawned,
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

it("only selects an installed system helper and permits Python only on Linux", () => {
  for (const platform of ["linux", "darwin"] as const) {
    expect(selectGroupHelper(platform, () => true)).toBe("/usr/bin/perl");
    expect(() => selectGroupHelper(platform, () => false)).toThrow(
      /Missing local agent launch helper.*perl/,
    );
  }
  const onlyPython = (file: string) => file === "/usr/bin/python3";
  expect(selectGroupHelper("linux", onlyPython)).toBe("/usr/bin/python3");
  expect(() => selectGroupHelper("darwin", onlyPython)).toThrow(/perl/);
});

const helpers = (["/usr/bin/perl", "/usr/bin/python3"] as const).filter((file) => existsSync(file));
it.each(helpers)(
  "keeps the session and records the private group before exec via %s",
  async (helper) => {
    const args = ["a b ' \" $HOME `echo abc`", "two\nlines", "--not-an-option"];
    const marker = join(dir, "args");
    const journal = join(dir, "journal");
    const proc = spawnAgent(
      process.execPath,
      [
        "-e",
        `
      const fs = require("node:fs");
      const leader = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      process.stdin.once("data", b => {
        fs.writeFileSync(process.argv[1], JSON.stringify({pid:process.pid, leader, args:process.argv.slice(3), input:String(b)}));
      });
    `,
        marker,
        journal,
        ...args,
      ],
      { cwd: dir, env: {} },
      (child) =>
        recordProcess(child, ([leader]) => {
          if (!existsSync(journal)) writeFileSync(journal, JSON.stringify(leader), { flush: true });
        }),
      helper,
    );
    try {
      await spawned(proc);
      const pid = proc.pid;
      if (!pid) throw Error("Missing group leader");
      const ps = (id: number, field: string) =>
        execFileSync("/bin/ps", ["-o", `${field}=`, "-p", String(id)], { encoding: "utf8" }).trim();
      expect(Number(ps(pid, "pgid"))).toBe(pid);
      expect(ps(pid, "pgid")).not.toBe(ps(process.pid, "pgid"));
      expect(Number(ps(pid, "ppid"))).toBe(process.pid);
      // Darwin redacts ps's session pointer. getsid compares the actual kernel IDs.
      if (existsSync("/usr/bin/python3")) {
        const ids = execFileSync(
          "/usr/bin/python3",
          [
            "-I",
            "-S",
            "-c",
            "import os,sys; print(os.getsid(int(sys.argv[1])),os.getsid(os.getppid()))",
            String(pid),
          ],
          { encoding: "utf8" },
        )
          .trim()
          .split(" ");
        expect(ids[0]).toBe(ids[1]);
      } else if (process.platform === "linux") {
        expect(ps(pid, "sid")).toBe(ps(process.pid, "sid"));
      } else {
        expect(ps(pid, "stat")).not.toContain("s");
      }
      const birth = await processRecordForTests.startOf(pid);
      expect(birth).toBeTruthy();
      const exited = once(proc, "exit");
      proc.stdin.end("protocol");
      expect((await exited)[0]).toBe(0);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
        pid,
        leader: [pid, birth],
        args,
        input: "protocol",
      });
    } finally {
      await killTree(proc);
    }
  },
);

it("withholds execution when durable recording fails", async () => {
  const marker = join(dir, "ran");
  const proc = spawnAgent(
    process.execPath,
    ["-e", "require('fs').writeFileSync(process.argv[1],'ran')", marker],
    { cwd: dir, env: {} },
    () => {
      throw Error("recording failed");
    },
  );
  const exited = once(proc, "exit");
  await expect(spawned(proc)).rejects.toThrow("recording failed");
  expect((await exited)[0]).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
});

it("stops background and nohup children in the agent group", async () => {
  const file = join(dir, "pids");
  const proc = spawnAgent(
    "/bin/sh",
    [
      "-c",
      `
    sleep 30 </dev/null >/dev/null 2>&1 &
    first=$!
    nohup sleep 30 </dev/null >/dev/null 2>&1 &
    echo "$first $!" > "$1"
    wait
  `,
      "sh",
      file,
    ],
    { cwd: dir, env: { PATH: "/usr/bin:/bin" } },
    (c) => recordProcess(c, () => {}),
  );
  try {
    await spawned(proc);
    await until(() => existsSync(file) && readFileSync(file, "utf8").includes("\n"));
    const children = readFileSync(file, "utf8").trim().split(" ").map(Number);
    expect(children).toHaveLength(2);
    expect(children.every(alive)).toBe(true);
    await killTree(proc);
    await until(() => children.every((pid) => !alive(pid)));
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
    PERL5OPT: "-MThisMustNeverBeLoaded",
    PERL5LIB: dir,
    PERLLIB: dir,
    PERL_UNICODE: "invalid",
    PYTHONHOME: dir,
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
