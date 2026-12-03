// The daemon's request protocol (spec 2026-12-01-local-agents-design, Part 4): one JSON body per
// request connection, one JSON reply. The kernel's own bodies (roll check, conversation-deleted
// notice) are handled before any of these.

import type { LocalizedName } from "@capybara-hq/plugin-sdk";

/** The agents the daemon can drive. */
export const AGENT_KINDS = ["claude", "codex", "agy"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export interface ChoiceOption {
  id: string;
  label: string;
}

/** What `detect` reports of one agent on this machine. */
export interface AgentDetection {
  kind: AgentKind;
  installed: boolean;
  version?: string;
  /** Null when the agent cannot tell. */
  loggedIn: boolean | null;
  reason?: string;
  models: ChoiceOption[];
  efforts: string[];
  modes: ChoiceOption[];
}

/** One usage window of an agent (the weekly and the 5-hour limits). */
export interface UsageWindow {
  window: "5h" | "weekly";
  /** 0 to 100, null when unknown. */
  usedPercent: number | null;
  /** ISO time the window resets, null when unknown. */
  resetsAt: string | null;
}

export interface UsageReport {
  kind: AgentKind;
  windows: UsageWindow[];
  reason?: string;
}

export type AgentRequest =
  | { op: "detect" }
  | { op: "usage"; kind: AgentKind }
  | {
      op: "start";
      conversationId: string;
      kind: AgentKind;
      /** Null is free mode: the person's home directory. */
      cwd: string | null;
      model?: string;
      effort?: string;
      mode?: string;
      text: string;
      messageId: string;
    }
  | {
      op: "send";
      conversationId: string;
      text: string;
      messageId: string;
      interrupt: boolean;
    }
  | { op: "answer"; conversationId: string; requestId: string; optionId: string }
  | { op: "stop"; conversationId: string }
  | { op: "delete"; conversationId: string };

export type AgentReply =
  | { ok: true }
  | { ok: true; agents: AgentDetection[] }
  | { ok: true; usage: UsageReport }
  | { ok: false; error: string };

/** What a driver reports, before the daemon turns it into external events. */
export type DriverEvent =
  | { type: "session"; sessionId: string }
  | { type: "message"; messageId: string; text: string }
  | { type: "delta"; messageId: string; text: string }
  | {
      type: "activity";
      activityId: string;
      title: string;
      detail?: string;
      status: "running" | "done" | "failed";
    }
  | {
      type: "request";
      requestId: string;
      title: string;
      detail?: string;
      options: { id: string; label: LocalizedName }[];
    }
  | { type: "turn"; state: "ended" | "failed"; error?: string };

/** What a driver needs to start a conversation. */
export interface DriverStartOptions {
  conversationId: string;
  /** The working directory, already resolved (free mode is the home directory). */
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
  text: string;
  messageId: string;
}

/** One agent process of one conversation (Task 4 implements the real ones). */
export interface Driver {
  /** Starts the first turn; returns once it runs (its events come through the sink). */
  start(opts: DriverStartOptions): Promise<void>;
  send(text: string, interrupt: boolean): Promise<void>;
  answer(requestId: string, optionId: string): Promise<void>;
  stop(): Promise<void>;
  /** Reattaches to a stored driver session; false when it cannot be resumed. */
  resume(sessionId: string): Promise<boolean>;
}

export type DriverSink = (e: DriverEvent) => void;

/** Detects, measures and creates the drivers of the agents on this machine. */
export interface AgentRegistry {
  detect(): Promise<AgentDetection[]>;
  usage(kind: AgentKind): Promise<UsageReport>;
  create(kind: AgentKind, sink: DriverSink): Driver;
}

export const isAgentKind = (x: unknown): x is AgentKind =>
  typeof x === "string" && (AGENT_KINDS as readonly string[]).includes(x);
