// What is installed, how old it is, whether it is logged in, what it offers and how much of its
// limits is used: each answer from the agent's own binary on the login PATH (its `--version`, its
// own login check, its own model list and usage report), never from its files. Every command is
// bounded; one that does not answer leaves its field unknown.

import { acpEnv, dedicatedProbe, ProbeCache, probeKey, probeVersion } from "./probe.js";

export { acpEnv, probeKey, probeVersion } from "./probe.js";

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LocalAgentKind, localAgentSpecs } from "@capybara-hq/plugin-sdk";
import { descriptors } from "../agents/index.js";
import type { AcpDescriptor } from "../agents/types.js";
import type {
  AgentDetection,
  AgentKind,
  ChoiceOption,
  InstallSource,
  UsageReport,
} from "../protocol.js";
import { AGENT_BINARIES, AGENT_LABELS, errorText } from "./base.js";
import {
  CLAUDE_MIN_VERSION,
  claudeControl,
  claudeLoggedOut,
  claudeModels,
  claudeUsageReport,
} from "./claude.js";
import { CODEX_MIN_VERSION, codexProbe, codexUsage } from "./codex.js";
import { modeChoices } from "./modes.js";
import {
  type Env,
  findExecutable,
  JsonRpcPeer,
  killTree,
  olderThan,
  runCommand,
  spawnAgent,
  spawned,
} from "./process.js";
import { dedicatedTestedUpTo, versionStatus, versionWarning } from "./version.js";

export interface AgentEnvOptions {
  /** The login environment (its PATH finds the binaries). */
  env: Env;
  /** Where the probes run (the person's home directory). */
  home: string;
  /** Scales every time limit (tests shorten them). */
  timeoutScale?: number;
}

type Dedicated = "claude" | "codex";
const MIN_VERSIONS = { claude: CLAUDE_MIN_VERSION, codex: CODEX_MIN_VERSION };

const LOGIN_STEPS: Record<Dedicated, string> = {
  claude: "Run `claude` on this computer and sign in.",
  codex: "Run `codex login` on this computer.",
};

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
  const info = init[0] ?? {};
  return {
    loggedIn: loggedIn ?? (claudeLoggedOut(info, o.env) ? false : null),
    ...claudeModels(info),
  };
}

async function probe(kind: Dedicated, file: string, o: AgentEnvOptions): Promise<Probe> {
  const run = { env: o.env, cwd: o.home, timeoutMs: scaled(o, PROBE_TIMEOUT_MS) };
  try {
    switch (kind) {
      case "claude":
        return await probeClaude(file, o);
      case "codex":
        return await codexProbe(file, run);
    }
  } catch (e) {
    return { loggedIn: null, models: [], efforts: [], reason: errorText(e) };
  }
}

/** A display hint from the resolved path only. Never used to establish executable identity. */
export function installSource(path: string): InstallSource {
  if (/\/\.asdf\/(shims|installs)\//.test(path)) return "asdf";
  if (path.includes("/lib/node_modules/")) return "npm";
  if (/^\/(opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/(Cellar|Caskroom)\//.test(path))
    return "homebrew";
  if (path.includes("/.local/share/claude/versions/")) return "official";
  return "unknown";
}

function installation(file: string) {
  const executablePath = realpathSync(file);
  return { executablePath, installSource: installSource(executablePath) };
}

/** One agent on this machine. */
export async function detectAgent(kind: AgentKind, o: AgentEnvOptions): Promise<AgentDetection> {
  if (kind !== "claude" && kind !== "codex") return detectAcpAgent(descriptors[kind], o);
  const label = AGENT_LABELS[kind];
  const name = AGENT_BINARIES[kind];
  const minVersion = MIN_VERSIONS[kind];
  const base = {
    kind,
    minVersion,
    checkedAt: new Date().toISOString(),
    modes: modeChoices(kind),
    testedUpTo: dedicatedTestedUpTo(kind),
  };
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
  let location: ReturnType<typeof installation>;
  try {
    location = installation(file);
  } catch {
    // The executable may have disappeared since PATH lookup.
    return { ...base, installed: false, outdated: false, loggedIn: null, models: [], efforts: [] };
  }
  const [version, p] = await Promise.all([
    probeVersion(dedicatedProbe(kind), file, o),
    probe(kind, file, o),
  ]);
  const outdated = version !== undefined && olderThan(version, minVersion);
  const reason = outdated
    ? `${label} ${version} is older than ${minVersion}; update it.`
    : p.loggedIn === false
      ? `${label} is not logged in. ${LOGIN_STEPS[kind]}`
      : version === undefined
        ? `${label} did not report its version.`
        : (p.reason ?? versionWarning({ label, testedUpTo: base.testedUpTo }, version));
  return {
    ...base,
    ...location,
    installed: true,
    ...(version !== undefined && { version }),
    outdated,
    versionStatus: versionStatus(base.testedUpTo, version),
    loggedIn: p.loggedIn,
    ...(reason !== undefined && reason !== "" && { reason }),
    models: p.models,
    efforts: p.efforts,
  };
}

/** The agent's own usage limits, or why there are none to show. */
export async function agentUsage(kind: AgentKind, o: AgentEnvOptions): Promise<UsageReport> {
  if (kind !== "claude" && kind !== "codex") return acpUsage(descriptors[kind], o);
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
    }
  } catch (e) {
    return {
      unsupported: true,
      reason: `${AGENT_LABELS[kind]} did not report its usage: ${errorText(e)}`,
    };
  }
}

type Handshake = NonNullable<AgentDetection["acp"]>;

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
    if (d.preExecIdentity) {
      file = realpathSync(file);
      if (d.preExecIdentity(file) !== "ok") return null;
    }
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
    checkedAt: new Date().toISOString(),
    testedUpTo,
    modes,
    installed: false,
    outdated: false,
    loggedIn: null,
    models: [],
    efforts: [],
  };
  const unavailable = (why: string, unavailable?: AgentDetection["unavailable"]) => ({
    ...(unavailable && { unavailable }),
    ...base,
    reason: `${why} ${d.installSteps ?? `Install ${label}.`}`,
  });
  const file = findExecutable(d.binary, o.env);
  if (!file) return unavailable(`${label} is not installed.`);
  try {
    const location = installation(file);
    Object.assign(base, location);
    const identity = d.preExecIdentity?.(location.executablePath);
    if (identity === "unknown")
      return unavailable(`Could not verify the identity of ${label}.`, "identity");
    const version = identity === "legacy" ? "legacy" : await probeVersion(d, file, o);
    if (version === "legacy") return unavailable(`Found a legacy version of ${label}.`, "legacy");
    base.versionStatus = versionStatus(testedUpTo, version);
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
    if (!acp) return unavailable(`${label} did not answer ACP initialize.`, "handshake");
    base.acp = acp;
    if (acp.protocolVersion !== 1)
      return unavailable(`${label} requires ACP protocol version 1.`, "handshake");
    if (d.agentName && !d.agentName.test(acp.name ?? ""))
      return unavailable(`Unexpected ACP identity for ${label}.`, "identity");
    base.installed = true;

    base.models = await discoverModels(d, file, o);
    if (base.loggedIn === false) base.reason = `${label} is not logged in. ${d.loginSteps}`;
    else {
      const warning = versionWarning(d, version);
      if (warning) base.reason = warning;
    }
    return base;
  } catch {
    return unavailable(`Could not check ${label}.`, "handshake");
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
