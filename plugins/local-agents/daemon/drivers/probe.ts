import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { hostname, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AcpDescriptor } from "../agents/types.js";
import { LaunchError } from "../failure.js";
import type { AgentEnvOptions } from "./detect.js";
import { agentEnv, type Env, findExecutable, parseVersion, runCommand } from "./process.js";

function asdfKimiEntry(home: string) {
  return join(
    home,
    ".asdf/installs/nodejs",
    process.versions.node,
    "lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs",
  );
}

// Never run an asdf shim to identify Kimi. Only map the exact single-version
// Node shim to its npm entry when the daemon already runs that Node installation.
// All callers still apply the normal Kimi identity checks to the resolved file.
export function acpExecutable(d: AcpDescriptor, env: Env) {
  const file = findExecutable(d.binary, env);
  if (!file || d.kind !== "kimi" || !env.HOME || !isAbsolute(env.HOME)) return file;
  const root = join(env.HOME, ".asdf");
  if (file !== join(root, "shims/kimi")) return file;
  try {
    if (realpathSync(file) !== file) return file;
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(256);
      const text = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
      const shim = `#!/usr/bin/env bash\n# asdf-plugin: nodejs ${process.versions.node}\nexec asdf exec "kimi" "$@"`;
      if (text !== shim && text !== `${shim}\n`) return file;
    } finally {
      closeSync(fd);
    }
    const prefix = join(root, "installs/nodejs", process.versions.node);
    if (realpathSync(join(prefix, "bin/node")) !== realpathSync(process.execPath)) return file;
    const entry = realpathSync(join(prefix, "bin/kimi"));
    if (entry !== asdfKimiEntry(env.HOME) || !statSync(entry).isFile()) return file;
    accessSync(entry, constants.X_OK);
    return entry;
  } catch {
    return file;
  }
}

// The npm entry uses env node. Do not let a project-local asdf selection
// replace the verified runtime between version, handshake and launch.
export function acpCommand(
  d: VersionProbe,
  file: string,
  env: Env,
  args: readonly string[],
): [string, string[]] {
  if (d.kind === "kimi" && env.HOME && file === asdfKimiEntry(env.HOME)) {
    return [process.execPath, [file, ...args]];
  }
  return [file, [...args]];
}

type VersionProbe = Pick<
  AcpDescriptor,
  "kind" | "version" | "stripEnv" | "env" | "accountEnv" | "preExecIdentity"
>;
export function dedicatedProbe(kind: "claude" | "codex"): VersionProbe {
  return { kind, version: parseVersion, stripEnv: [] };
}
export function acpEnv(d: VersionProbe, env: Env): Env {
  const result = agentEnv(env);
  for (const name of d.stripEnv) delete result[name];
  return { ...result, ...d.env };
}

export function probeKey(
  d: VersionProbe,
  file: string,
  o: AgentEnvOptions,
  args: readonly string[],
) {
  const path = realpathSync(file);
  const { size, mtimeMs } = statSync(path);
  const env = acpEnv(d, o.env);
  const account = createHash("sha256")
    .update(JSON.stringify((d.accountEnv ?? []).map((name) => [name, env[name]])))
    .digest("hex");
  return JSON.stringify([
    d.kind,
    path,
    size,
    mtimeMs,
    args,
    hostname(),
    userInfo().username,
    o.home,
    env.HOME,
    account,
  ]);
}

// Each daemon registry owns its environment. Keep only parsed results, never command output.
export class ProbeCache<T> {
  private readonly entries = new WeakMap<Env, Map<string, { value: T; until: number }>>();
  delete(env: Env, key: string) {
    this.entries.get(env)?.delete(key);
  }
  get(env: Env, key: string) {
    const entry = this.entries.get(env)?.get(key);
    return entry && entry.until > Date.now() ? entry.value : undefined;
  }
  set(env: Env, key: string, value: T, success: boolean) {
    const map = this.entries.get(env) ?? new Map();
    this.entries.set(env, map);
    if (map.size >= 128) map.clear();
    map.set(key, { value, until: success ? Infinity : Date.now() + 60000 });
  }
}
const versions = new ProbeCache<string | null>();
/** Detection may reuse a result. A fresh launch always probes and refreshes the cache. */
export async function probeVersion(
  d: VersionProbe,
  file: string,
  o: AgentEnvOptions,
  purpose: "detect" | "launch" = "detect",
) {
  if (d.preExecIdentity) {
    file = realpathSync(file);
    const identity = d.preExecIdentity(file);
    if (identity === "legacy") return "legacy";
    if (identity !== "ok")
      throw new LaunchError(
        "Could not verify the executable before probing its version.",
        "identity_mismatch",
      );
  }
  const args = ["--version"];
  const key = probeKey(d, file, o, args);
  const cached = purpose === "detect" ? versions.get(o.env, key) : undefined;
  if (cached !== undefined) return cached ?? undefined;
  const r = await runCommand(...acpCommand(d, file, o.env, args), {
    cwd: o.home,
    env: acpEnv(d, o.env),
    timeoutMs: Math.max(1, Math.round(10000 * (o.timeoutScale ?? 1))),
  });
  const parsed = d.version(`${r.stdout}\n${r.stderr}`);
  const value = parsed === "legacy" || (!r.timedOut && r.code === 0) ? parsed : undefined;
  versions.set(o.env, key, value ?? null, value !== undefined && value !== "legacy");
  return value;
}
