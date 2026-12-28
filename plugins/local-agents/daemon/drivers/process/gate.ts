import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Env } from "./env.js";
import { type Child, exited } from "./table.js";

// No part of the executable path or arguments is parsed as shell syntax.
// The watcher has no protocol descriptors. Only this daemon holds the other end
// of fd 4, so a hard crash also stops the private group without another boot.
const GATE = `
printf g >&5 || exit 125
exec 5>&-
IFS= read -r ready <&3 && [ "$ready" = go ] || exit 125
exec 3<&-
( IFS= read -r ignored <&4; kill -KILL 0 ) </dev/null >/dev/null 2>&1 &
exec 4<&-
exec "$@"
`;

const PERL = "/usr/bin/perl";
const PYTHON = "/usr/bin/python3";
export type Helper = typeof PERL | typeof PYTHON;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export class MissingLaunchHelper extends Error {}

export function selectGroupHelper(platform: NodeJS.Platform, available = executable): Helper {
  if (available(PERL)) return PERL;
  if (platform === "linux" && available(PYTHON)) return PYTHON;
  throw new MissingLaunchHelper(
    platform === "linux"
      ? "Missing local agent launch helper. Install Perl at /usr/bin/perl or Python 3 at /usr/bin/python3."
      : "Missing local agent launch helper. This machine needs Perl at /usr/bin/perl.",
  );
}

// Node's detached option creates a session. Change only the group, then replace
// the helper with the gate in the same process. Never evaluate arguments as code.
function groupArgs(helper: Helper): string[] {
  return helper === PERL
    ? [
        "-MPOSIX",
        "-e",
        "POSIX::setpgid(0,0) or die; getpgrp() == $$ or die; exec { $ARGV[0] } @ARGV or die;",
        "--",
      ]
    : ["-I", "-S", "-c", "import os,sys; os.setpgid(0,0); os.execv(sys.argv[1],sys.argv[1:])"];
}

// The gate signals on its own pipe only after setpgid and exec. A lost
// handshake, a revoked admission or a failed journal write must close fd 3.
export async function releaseGate(child: Child, record: (proc: Child) => void): Promise<void> {
  const ready = child.stdio.at(5) as Readable;
  const gate = child.stdio[3] as Writable;
  gate.on("error", () => undefined);
  const timeout = setTimeout(() => ready.destroy(Error("Agent launch helper timed out.")), 10000);
  try {
    for await (const chunk of ready) {
      if (String(chunk) !== "g" || exited(child)) break;
      record(child);
      gate.end("go\n");
      return;
    }
    throw Error("The launch helper could not create the agent process group.");
  } catch (error) {
    gate.destroy();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function gateOptions(env: Env) {
  const clean: Env = {};
  const restore: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      key.startsWith("PERL") ||
      key.startsWith("PYTHON") ||
      key.startsWith("BASH_FUNC_") ||
      key === "ENV" ||
      key === "BASH_ENV"
    )
      restore.push(`${key}=${value}`);
    else clean[key] = value;
  }
  return { env: clean, argv: restore.length ? ["/usr/bin/env", ...restore] : [] };
}

export function spawnGrouped(
  file: string,
  args: string[],
  opts: { cwd: string; env: Env },
  helper = selectGroupHelper(process.platform),
): Child {
  if (file.includes("=")) throw Error("CLI path cannot contain an equals sign.");
  if (!isAbsolute(file)) throw Error("Expected absolute CLI path.");
  const gate = gateOptions(opts.env);
  return spawn(
    helper,
    [...groupArgs(helper), "/bin/sh", "-c", GATE, "sh", ...gate.argv, file, ...args],
    {
      cwd: opts.cwd,
      env: gate.env,
      detached: false,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
    },
  );
}
