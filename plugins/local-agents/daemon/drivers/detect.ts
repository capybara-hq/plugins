// What is installed, how old it is, whether it is logged in, what it offers and how much of its
// limits is used: each answer from the agent's own binary on the login PATH (its `--version`, its
// own login check, its own model list and usage report), never from its files. Every command is
// bounded; one that does not answer leaves its field unknown.

import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { type LocalAgentKind, localAgentSpecs } from "@capybara-hq/plugin-sdk";
import type { AcpDescriptor } from "../agents/types.js";
import type { AgentDetection, AgentKind, ChoiceOption, UsageReport } from "../protocol.js";
import { AGY_MIN_VERSION, AGY_MODES, agyProbe, agyUsage } from "./agy.js";
import { AGENT_BINARIES, AGENT_LABELS, errorText } from "./base.js";
import {
  CLAUDE_MIN_VERSION,
  CLAUDE_MODES,
  claudeControl,
  claudeModels,
  claudeUsageReport,
} from "./claude.js";
import { CODEX_MIN_VERSION, CODEX_MODES, codexProbe, codexUsage } from "./codex.js";
import {
  agentEnv,
  type Env,
  findExecutable,
  JsonRpcPeer,
  killTree,
  olderThan,
  parseVersion,
  runCommand,
  spawnAgent,
  spawned,
} from "./process.js";

export interface AgentEnvOptions {
  /** The login environment (its PATH finds the binaries). */
  env: Env;
  /** Where the probes run (the person's home directory). */
  home: string;
  /** Scales every time limit (tests shorten them). */
  timeoutScale?: number;
}

const MIN_VERSIONS: Record<AgentKind, string> = {
  claude: CLAUDE_MIN_VERSION,
  codex: CODEX_MIN_VERSION,
  agy: AGY_MIN_VERSION,
};

const MODES: Record<AgentKind, ChoiceOption[]> = {
  claude: CLAUDE_MODES,
  codex: CODEX_MODES,
  agy: AGY_MODES,
};

const LOGIN_STEPS: Record<AgentKind, string> = {
  claude: "Run `claude` on this computer and sign in.",
  codex: "Run `codex login` on this computer.",
  agy: "Run `agy` on this computer and sign in with Google.",
};

const VERSION_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 20_000;
/** Antigravity's usage report takes 4–8 s; Codex's app server needs a few seconds to start. */
const USAGE_TIMEOUT_MS = 30_000;

const scaled = (o: AgentEnvOptions, ms: number) =>
  Math.max(1, Math.round(ms * (o.timeoutScale ?? 1)));

interface Probe {
  loggedIn: boolean | null;
  models: ChoiceOption[];
  efforts: string[];
  reason?: string;
}

async function probeClaude(file: string, o: AgentEnvOptions): Promise<Probe> {
  const run = { env: o.env, cwd: o.home, timeoutMs: scaled(o, PROBE_TIMEOUT_MS) };
  const [auth, init] = await Promise.all([
    runCommand(file, ["auth", "status", "--json"], run),
    claudeControl(file, [{ subtype: "initialize" }], run).catch((e: unknown) => e),
  ]);
  let loggedIn: boolean | null = null;
  try {
    const status = JSON.parse(auth.stdout) as { loggedIn?: unknown };
    if (typeof status.loggedIn === "boolean") loggedIn = status.loggedIn;
  } catch {
    // an older CLI without `auth status --json`: unknown
  }
  if (init instanceof Error || !Array.isArray(init))
    return {
      loggedIn,
      models: [],
      efforts: [],
      reason: `Claude Code did not list its models: ${errorText(init)}`,
    };
  return { loggedIn, ...claudeModels(init[0] ?? {}) };
}

async function probe(kind: AgentKind, file: string, o: AgentEnvOptions): Promise<Probe> {
  const run = { env: o.env, cwd: o.home, timeoutMs: scaled(o, PROBE_TIMEOUT_MS) };
  try {
    switch (kind) {
      case "claude":
        return await probeClaude(file, o);
      case "codex":
        return await codexProbe(file, run);
      case "agy": {
        const r = await agyProbe(file, run);
        return {
          loggedIn: r.loggedIn,
          models: r.models,
          // the thinking level is part of each model id
          efforts: [],
          ...(r.reason !== undefined && r.reason !== "" && { reason: r.reason }),
        };
      }
    }
  } catch (e) {
    return { loggedIn: null, models: [], efforts: [], reason: errorText(e) };
  }
}

/** One agent on this machine. */
export async function detectAgent(kind: AgentKind, o: AgentEnvOptions): Promise<AgentDetection> {
  const label = AGENT_LABELS[kind];
  const name = AGENT_BINARIES[kind];
  const minVersion = MIN_VERSIONS[kind];
  const base = { kind, minVersion, modes: MODES[kind] };
  const file = findExecutable(name, o.env);
  if (file === undefined)
    return {
      ...base,
      installed: false,
      outdated: false,
      loggedIn: null,
      models: [],
      efforts: [],
      reason: `${label} is not installed on this computer: no \`${name}\` on the login PATH.`,
    };
  const [v, p] = await Promise.all([
    runCommand(file, ["--version"], {
      env: o.env,
      cwd: o.home,
      timeoutMs: scaled(o, VERSION_TIMEOUT_MS),
    }),
    probe(kind, file, o),
  ]);
  const version = parseVersion(`${v.stdout}\n${v.stderr}`);
  const outdated = version !== undefined && olderThan(version, minVersion);
  const reason = outdated
    ? `${label} ${version} is older than ${minVersion}; update it.`
    : p.loggedIn === false
      ? `${label} is not logged in. ${LOGIN_STEPS[kind]}`
      : version === undefined
        ? `${label} did not report its version.`
        : p.reason;
  return {
    ...base,
    installed: true,
    ...(version !== undefined && { version }),
    outdated,
    loggedIn: p.loggedIn,
    ...(reason !== undefined && reason !== "" && { reason }),
    models: p.models,
    efforts: p.efforts,
  };
}

/** The agent's own usage limits, or why there are none to show. */
export async function agentUsage(kind: AgentKind, o: AgentEnvOptions): Promise<UsageReport> {
  const name = AGENT_BINARIES[kind];
  const file = findExecutable(name, o.env);
  if (file === undefined)
    return {
      unsupported: true,
      reason: `${AGENT_LABELS[kind]} is not installed on this computer: no \`${name}\` on the login PATH.`,
    };
  const run = { env: o.env, cwd: o.home, timeoutMs: scaled(o, USAGE_TIMEOUT_MS) };
  try {
    switch (kind) {
      case "claude": {
        const [init, usage] = await claudeControl(
          file,
          [{ subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true }],
          run,
        );
        return claudeUsageReport(init ?? {}, usage ?? {});
      }
      case "codex":
        return await codexUsage(file, run);
      case "agy":
        return await agyUsage(file, run);
    }
  } catch (e) {
    return {
      unsupported: true,
      reason: `${AGENT_LABELS[kind]} did not report its usage: ${errorText(e)}`,
    };
  }
}

export function acpEnv(d: AcpDescriptor, env: Env): Env {
  const result = agentEnv(env);
  for (const name of d.stripEnv) delete result[name];
  return { ...result, ...d.env };
}

export function probeKey(
  d: AcpDescriptor,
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
class ProbeCache<T> {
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
type Handshake = NonNullable<AgentDetection["acp"]>;
const versions = new ProbeCache<string | null>();
const logins = new ProbeCache<boolean | null>();
const observed = new ProbeCache<boolean>();
const handshakes = new ProbeCache<Handshake | null>();
const listings = new ProbeCache<ChoiceOption[]>();

function command(
  d: AcpDescriptor,
  file: string,
  o: AgentEnvOptions,
  args: readonly string[],
  ms = PROBE_TIMEOUT_MS,
) {
  return runCommand(file, [...args], {
    cwd: o.home,
    env: acpEnv(d, o.env),
    timeoutMs: scaled(o, ms),
  });
}

export async function probeVersion(d: AcpDescriptor, file: string, o: AgentEnvOptions) {
  const args = ["--version"];
  const key = probeKey(d, file, o, args);
  const cached = versions.get(o.env, key);
  if (cached !== undefined) return cached ?? undefined;
  const r = await command(d, file, o, args, VERSION_TIMEOUT_MS);
  const parsed = d.version(`${r.stdout}\n${r.stderr}`);
  const value = parsed === "legacy" || (!r.timedOut && r.code === 0) ? parsed : undefined;
  versions.set(o.env, key, value ?? null, value !== undefined && value !== "legacy");
  return value;
}

export function recordAcpLogin(
  d: AcpDescriptor,
  file: string,
  o: AgentEnvOptions,
  loggedIn: boolean,
) {
  const key = probeKey(d, file, o, d.acpArgs);
  if (loggedIn) observed.delete(o.env, key);
  else observed.set(o.env, key, false, false);
  if (d.login) logins.delete(o.env, probeKey(d, file, o, d.login.args));
}
export async function probeLogin(
  d: AcpDescriptor,
  file: string,
  o: AgentEnvOptions,
): Promise<boolean | null> {
  if (!d.login) return null;
  const { args, exit, accept } = d.login;
  const key = probeKey(d, file, o, args);
  const cached = logins.get(o.env, key);
  if (cached !== undefined) return cached;
  const r = await command(d, file, o, args);
  const value =
    r.code === null || r.timedOut || accept?.(r.stdout, r.stderr) === false
      ? null
      : (exit[r.code] ?? null);
  logins.set(o.env, key, value, value === true);
  return value;
}

async function initialize(
  d: AcpDescriptor,
  file: string,
  o: AgentEnvOptions,
): Promise<Handshake | null> {
  const cwd = mkdtempSync(join(tmpdir(), "capybara-acp-"));
  try {
    const child = spawnAgent(file, [...d.acpArgs], { cwd, env: acpEnv(d, o.env) });
    try {
      const peer = new JsonRpcPeer(child, {
        jsonrpc: true,
        onRequest: () => {},
        onNotification: () => {},
        onClose: () => {},
      });
      await spawned(child);
      const reply = await peer.request<{
        protocolVersion: number;
        agentInfo?: { name?: string };
        agentCapabilities?: Record<string, unknown>;
      }>("initialize", { protocolVersion: 1, clientCapabilities: {} }, scaled(o, 15000));
      const name = reply.agentInfo?.name;
      return {
        protocolVersion: reply.protocolVersion,
        ...(typeof name === "string" && { name }),
        capabilities: reply.agentCapabilities ?? {},
      };
    } finally {
      child.stdin.end();
      await killTree(child, 500);
    }
  } catch {
    return null;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function discoverModels(d: AcpDescriptor, file: string, o: AgentEnvOptions) {
  if (!d.models) return [];
  const { args, parse } = d.models;
  const key = probeKey(d, file, o, args);
  const cached = listings.get(o.env, key);
  if (cached) return cached;
  const r = await command(d, file, o, args);
  let models: ChoiceOption[] = [];
  if (!r.timedOut && r.code === 0) {
    try {
      models = parse(r.stdout);
    } catch {
      /* An unfamiliar format leaves the default model available. */
    }
  }
  listings.set(o.env, key, models, models.length > 0);
  return models;
}

type Detection<K extends LocalAgentKind> = Omit<AgentDetection, "kind"> & { kind: K };
/** A warning for a person is a refusal for an agent-initiated launch. */
export function versionWarning(d: AcpDescriptor, version: string | undefined): string | undefined {
  if (!version) return `${d.label} did not report its version.`;
  if (d.testedUpTo === "unverified") return `${d.label} has not been tested with Capybara.`;
  if (olderThan(d.testedUpTo, version))
    return `${d.label} ${version} is newer than the version Capybara was tested with.`;
  return undefined;
}

export async function detectAcpAgent<K extends LocalAgentKind>(
  d: AcpDescriptor<K>,
  o: AgentEnvOptions,
): Promise<Detection<K>> {
  const { kind, minVersion, testedUpTo, label } = d;
  const modes =
    localAgentSpecs()
      .find((s) => s.kind === kind)
      ?.modes.map(({ id }) => ({ id, label: id })) ?? [];
  const base: Detection<K> = {
    kind,
    minVersion,
    testedUpTo,
    modes,
    installed: false,
    outdated: false,
    loggedIn: null,
    models: [],
    efforts: [],
  };
  const unavailable = (why: string) => ({
    ...base,
    reason: `${why} ${d.installSteps ?? `Install ${label}.`}`,
  });
  const file = findExecutable(d.binary, o.env);
  if (!file) return unavailable(`${label} is not installed.`);
  try {
    const identity = d.preExecIdentity?.(realpathSync(file));
    if (identity === "unknown") return unavailable(`Could not verify the identity of ${label}.`);
    const version = identity === "legacy" ? "legacy" : await probeVersion(d, file, o);
    if (version === "legacy") return unavailable(`Found a legacy version of ${label}.`);
    if (version !== undefined) {
      base.version = version;
      if (olderThan(version, minVersion))
        return {
          ...unavailable(`${label} ${version} is older than ${minVersion}. Update it.`),
          installed: true,
          outdated: true,
        };
    }
    const key = probeKey(d, file, o, d.acpArgs);
    base.loggedIn = observed.get(o.env, key) ?? (await probeLogin(d, file, o));
    let acp = handshakes.get(o.env, key);
    if (acp === undefined) {
      acp = await initialize(d, file, o);
      handshakes.set(
        o.env,
        key,
        acp,
        acp?.protocolVersion === 1 && (!d.agentName || d.agentName.test(acp.name ?? "")),
      );
    }
    if (!acp) return unavailable(`${label} did not answer ACP initialize.`);
    base.acp = acp;
    if (acp.protocolVersion !== 1) return unavailable(`${label} requires ACP protocol version 1.`);
    if (d.agentName && !d.agentName.test(acp.name ?? ""))
      return unavailable(`Unexpected ACP identity for ${label}.`);
    base.installed = true;
    base.models = await discoverModels(d, file, o);
    if (base.loggedIn === false) base.reason = `${label} is not logged in. ${d.loginSteps}`;
    else {
      const warning = versionWarning(d, version);
      if (warning) base.reason = warning;
    }
    return base;
  } catch {
    return unavailable(`Could not check ${label}.`);
  }
}

export async function acpUsage(d: AcpDescriptor, o: AgentEnvOptions): Promise<UsageReport> {
  const unsupported = { unsupported: true as const, reason: `${d.label} did not report usage.` };
  if (!d.usage) return unsupported;
  const file = findExecutable(d.binary, o.env);
  if (!file) return unsupported;
  try {
    if (d.preExecIdentity && d.preExecIdentity(realpathSync(file)) !== "ok") return unsupported;
    const version = await probeVersion(d, file, o);
    if (version === "legacy" || (version && olderThan(version, d.minVersion))) return unsupported;
    const r = await command(d, file, o, d.usage.args, USAGE_TIMEOUT_MS);
    if (!r.timedOut && r.code === 0) return d.usage.parse(r.stdout, r.stderr);
  } catch {
    /* Usage is optional. */
  }
  return unsupported;
}
