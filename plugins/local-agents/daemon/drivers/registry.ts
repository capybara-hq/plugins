// The daemon's real agents: Claude Code, Codex and Antigravity as installed on the person's
// machine, run in the login environment the device gave the daemon.

import { homedir } from "node:os";
import {
  AGENT_KINDS,
  type AgentDetection,
  type AgentKind,
  type AgentRegistry,
  type Driver,
  type DriverSink,
  type UsageReport,
} from "../protocol.js";
import { AGY_MODES, AgyDriver } from "./agy.js";
import { CLAUDE_MODES, ClaudeDriver } from "./claude.js";
import { CODEX_MODES, CodexDriver } from "./codex.js";
import { type AgentEnvOptions, agentUsage, detectAgent } from "./detect.js";
import { agentEnv, type Env, killAllAgents } from "./process.js";

export class RealRegistry implements AgentRegistry {
  private readonly o: AgentEnvOptions;

  constructor(opts: { env?: Env; home?: string; timeoutScale?: number } = {}) {
    this.o = {
      env: agentEnv(opts.env ?? process.env),
      home: opts.home ?? homedir(),
      ...(opts.timeoutScale !== undefined && { timeoutScale: opts.timeoutScale }),
    };
  }

  detect(): Promise<AgentDetection[]> {
    return Promise.all(AGENT_KINDS.map((k) => detectAgent(k, this.o)));
  }

  usage(kind: AgentKind): Promise<UsageReport> {
    return agentUsage(kind, this.o);
  }

  create(kind: AgentKind, sink: DriverSink): Driver {
    const ctx = {
      env: this.o.env,
      ...(this.o.timeoutScale !== undefined && { timeoutScale: this.o.timeoutScale }),
    };
    switch (kind) {
      case "claude":
        return new ClaudeDriver(ctx, sink);
      case "codex":
        return new CodexDriver(ctx, sink);
      case "agy":
        return new AgyDriver(ctx, sink);
    }
  }

  close(): Promise<void> {
    return killAllAgents();
  }
}

export function checkMode(kind: AgentKind, mode: string) {
  const choices = { agy: AGY_MODES, codex: CODEX_MODES, claude: CLAUDE_MODES }[kind];
  if (!choices.some((choice) => choice.id === mode)) throw Error("Unknown local agent mode.");
}
