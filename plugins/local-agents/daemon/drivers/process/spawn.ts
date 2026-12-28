import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import type { Env } from "./env.js";
import { type Helper, releaseGate, spawnGrouped } from "./gate.js";
import type { Child } from "./table.js";
import { killRecordedSync, killTree, registerChild } from "./tracking.js";

let exitHookInstalled = false;
const launches = new WeakMap<Child, Promise<void>>();

export function spawnAgent(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
  record?: (proc: Child) => void,
  helper?: Helper,
): Child {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // the daemon going away takes every agent process tree with it
    process.on("exit", () => killRecordedSync());
  }
  const child: Child = record
    ? spawnGrouped(file, args, opts, helper)
    : spawn(file, args, { ...opts, detached: false, stdio: "pipe" });
  registerChild(child);
  // a closed pipe must not throw out of the daemon
  child.stdin.on("error", () => undefined);
  if (record && child.pid !== undefined) {
    const lifetime = child.stdio[4] as Writable;
    lifetime.on("error", () => undefined);
    child.once("exit", () => lifetime.destroy());
    const launch = releaseGate(child, record);
    launches.set(child, launch);
    // Direct users may observe exit instead of awaiting spawned().
    void launch.catch(() => undefined);
  }
  return child;
}

/** Resolves once the process is running, or rejects with the reason it could not start. */
export function spawned(child: Child): Promise<void> {
  const launch = launches.get(child);
  if (launch) return launch;
  return new Promise((resolve, reject) => {
    if (child.pid !== undefined) {
      resolve();
      return;
    }
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the program could not be started. */
  error?: string;
}

/** Runs a short command to its end, killed (with its process tree) after `timeoutMs`. */
export async function runCommand(
  file: string,
  args: string[],
  opts: { env: Env; cwd: string; timeoutMs: number; maxBytes?: number },
): Promise<RunResult> {
  const max = opts.maxBytes ?? 1024 * 1024;
  const child = spawnAgent(file, args, { cwd: opts.cwd, env: opts.env });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    if (stdout.length < max) stdout += c;
  });
  child.stderr.on("data", (c: string) => {
    if (stderr.length < max) stderr += c;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // a descendant still holding the pipes must not keep the command pending
    void killTree(child, 500).then(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    });
  }, opts.timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (c) => resolve(c));
    });
    // a probe's leftovers never outlive it (they would run unsandboxed until the daemon exits)
    await killTree(child, 500);
    return { code, stdout, stderr, timedOut };
  } catch (e) {
    return {
      code: null,
      stdout,
      stderr,
      timedOut,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}
