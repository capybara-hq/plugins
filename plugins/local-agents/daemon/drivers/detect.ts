// What is installed, how old it is, whether it is logged in, what it offers and how much of its
// limits is used: each answer from the agent's own binary on the login PATH (its `--version`, its
// own login check, its own model list and usage report), never from its files. Every command is
// bounded; one that does not answer leaves its field unknown.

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
import { type Env, findExecutable, olderThan, parseVersion, runCommand } from "./process.js";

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
