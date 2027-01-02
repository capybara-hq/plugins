// The daemon's request protocol (spec 2026-12-01-local-agents-design, Part 4): one JSON body per
// request connection, one JSON reply. The kernel's own bodies (roll check, conversation-deleted
// notice) are handled before any of these.

import type {
  AnswerDecision,
  ExternalEvent,
  ExternalNoticeCode,
  ExternalRequestCloseReason,
  ExternalReview,
  ExternalTurnFailureCode,
  LocalizedName,
  LocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";

/** The agents the daemon can drive. */
// capybara:allow-module-state read-only list of supported CLI identifiers shared with the target
export const AGENT_KINDS = ["claude", "codex", "agy", "copilot", "qwen", "kimi"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export interface ChoiceOption {
  efforts?: string[];
  id: string;
  label: string;
}

export type InstallSource = "homebrew" | "npm" | "asdf" | "official" | "unknown";

/** What `detect` reports of one agent on this machine. */
export interface AgentDetection {
  checkedAt?: string;
  executablePath?: string;
  installSource?: InstallSource;
  testedUpTo?: string;
  versionStatus?: "unverified" | "unknown" | "newer" | "verified";
  unavailable?: "legacy" | "identity" | "handshake";
  acp?: { protocolVersion: number; name?: string; capabilities: Record<string, unknown> };
  kind: AgentKind;
  installed: boolean;
  version?: string;
  /** The oldest version the driver works with (major.minor). */
  minVersion: string;
  /** True when the installed version is older than `minVersion`. */
  outdated: boolean;
  /** Null when the agent cannot tell. */
  loggedIn: boolean | null;
  /** Why the agent is not usable, or what could not be checked. */
  reason?: string;
  models: ChoiceOption[];
  efforts: string[];
  /** Permission modes from the SDK in table order. */
  modes: ChoiceOption[];
}

/** One usage window of an agent, as the agent itself reports it. */
export interface UsageWindow {
  /** Stable per agent (`5h`, `weekly`, or the agent's own bucket id). */
  id: string;
  label: string;
  /** 0 to 100. */
  usedPercent: number;
  /** ISO time the window resets, null when the agent does not say. */
  resetsAt: string | null;
}

/** The agent's own usage limits, or why there are none to show. */
export type UsageReport =
  | { windows: UsageWindow[]; plan?: string; account?: string }
  | { unsupported: true; reason: string };

export type AgentRequest =
  /**
   * `background`: answer `{ ok: true }` at once and emit the result later as a device event body
   * (`{ detect }` / `{ usage }`, {@link DeviceReportBody}): a caller that must not wait for a slow
   * probe (the new conversation page) refreshes its cache this way.
   */
  | { op: "detect"; background?: boolean }
  | { op: "usage"; kind: AgentKind; background?: boolean }
  | {
      op: "start";
      conversationId: string;
      kind: AgentKind;
      /** Null selects free mode. */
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
  | {
      op: "answer";
      conversationId: string;
      requestId: string;
      optionId: string;
      /** Lowercase SHA-256 hex of the reviewed UTF-8 text. Required for positive approvals. */
      digest?: string;
      /** Absolute decision expiry in milliseconds since the Unix epoch. Required for positive approvals. */
      expiresAt?: number;
    }
  | { op: "stop"; conversationId: string }
  | { op: "delete"; conversationId: string };

export type RestartReason = "placement_sealed" | "reconciliation_pending";
export type AgentReply =
  | { ok: true; code: "already_handled" }
  | {
      ok: false;
      code: "service_restarting";
      reason: RestartReason;
      error: string;
      reported?: never;
    }
  | { ok: true }
  | { ok: true; agents: AgentDetection[] }
  | { ok: true; usage: UsageReport }
  /**
   * `reported`: the daemon already emitted the failure as an `external_turn` `failed` of the
   * conversation, so the caller must not report it a second time. `code` names a refusal the
   * caller handles on its own: `request_closed`, an answer to a request no agent waits for any
   * more, or `tree_gone` when the tree is absent before acceptance.
   */
  | {
      ok: false;
      error: string;
      reported?: true;
      failureCode?: ExternalTurnFailureCode;
      code?: "request_closed" | "tree_gone";
    };

/** What a background `detect` or `usage` emits once it is done (no conversation of its own). */
export type DeviceReportBody =
  | { detect: AgentDetection[] }
  | { usage: { kind: AgentKind; report: UsageReport; inventoryAt: string; startedAt: string } };

/** Display only. Answer decisions remain bound to each option. */
export type RequestPurpose = Extract<
  ExternalEvent,
  { type: "external_request" }
>["payload"]["purpose"];

/** What a driver reports, before the daemon turns it into external events. */
export type DriverEvent =
  | { type: "session"; sessionId: string; version?: string; cwd?: string }
  | { type: "notice"; noticeId: string; code: ExternalNoticeCode }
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
      purpose?: RequestPurpose;
      requestId: string;
      title: string;
      detail?: string;
      command?: string;
      cwd?: string;
      options: { id: string; label: LocalizedName; decision: AnswerDecision }[];
      review?: ExternalReview;
    }
  | {
      type: "request_closed";
      requestId: string;
      reason: ExternalRequestCloseReason;
    }
  | {
      type: "turn";
      state: "ended" | "failed";
      cancelled?: boolean;
      /** Driver-local ID of the first completed reply. Never serialized as a terminal field. */
      replyMessageId?: string;
      contextWindow?: Readonly<{ used: number; total: number }>;
      error?: string;
      code?: ExternalTurnFailureCode;
      diagnostic?: string;
    };

export const OPEN_REQUESTS_MAX = 50;

/** What a driver needs to run a conversation's agent process. */
export interface DriverSessionOptions {
  initiator: "agent" | "person";
  storedCwd?: string;
  /** The daemon checks new messages on admission. Queued messages need a fresh check on dispatch. */
  launch?: {
    persist?(session: { sessionId: string; version?: string; cwd: string }): Promise<void>;
    mapping(kind: AgentKind, id: string): import("@capybara-hq/plugin-sdk").LocalAgentModeSpec;
    claim(): void;
    record(child: import("node:child_process").ChildProcessWithoutNullStreams): void;
    /** A hint to recheck this launch's existing evidence. No state or authorization travels here. */
    observationChanged?(): void;
    exited(reason: "failed" | "interrupted" | "exited"): void;
  };
  checkTurn?: () => void;
  conversationId: string;
  /** The working directory, already resolved. */
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
}

/** What a driver needs to start a conversation. */
export interface DriverStartOptions extends DriverSessionOptions {
  text: string;
  messageId: string;
}

/** The admission identity travels with its dispatch check, even if the check fails. */
export type DriverTurn = Pick<DriverStartOptions, "messageId" | "checkTurn"> & {
  /** Only a person may add input to a live turn. Keep its existing approval binding. */
  checkSteer?: () => void;
};

/** Native session identity comes from the daemon, never from the caller. */
export type IdleCatalogScope = Readonly<
  Pick<
    LocalSessionReadRequest,
    "agent" | "conversationId" | "cwd" | "mode" | "model" | "effort" | "turnId"
  > & { sessionId: string }
>;

export type CodexReadScope = IdleCatalogScope & { readonly readConnectionId: string };
export interface OwnerReadFence {
  signal: AbortSignal;
  remaining: () => number;
  current: () => boolean;
}

/** Positive in-memory evidence only. Missing observations are unknown. */
export type DriverObservation = "idle" | "running";

/** Private to the daemon. Match against durable identity and admission before using. */
export type DriverResumeEvidence = Readonly<{
  sessionId: string;
  cwd: string;
  disposition: "attempt" | "new_conversation";
}>;

/** Verification evidence passed from the daemon to the driver right before replying. */
export interface AnswerVerification {
  decision: AnswerDecision;
  digest?: string;
  expiresAt?: number;
  now?: number;
}

/**
 * One agent process of one conversation. Every `start` and every `send` that resolves ends in
 * exactly one `turn` event (a send queued behind a running turn too); a call that throws reports
 * none. After `stop` no event comes.
 */
export interface Driver {
  /** Passive snapshot. Must never probe, launch, dispatch or refresh the driver. */
  observe?(): DriverObservation | undefined;
  idleCommands?(scope: IdleCatalogScope): import("./session-read-pipe.js").ReadSnapshot | undefined;
  commandHint?(scope: CodexReadScope): import("./session-read-pipe.js").ReadSnapshot | undefined;
  readGoal?(
    scope: CodexReadScope,
    fence: OwnerReadFence,
  ): Promise<import("./session-read-pipe.js").ReadSnapshot | undefined>;
  resumeEvidence?(): DriverResumeEvidence | undefined;
  readonly interruptReason?: "cancelled";
  /** Starts the first turn; returns once it runs (its events come through the sink). */
  start(opts: DriverStartOptions): Promise<void>;
  /** Steers or queues input, or cancels the active turn first for an interrupt. */
  send(text: string, interrupt: boolean, turn?: DriverTurn): Promise<void>;
  /**
   * Answers an open request of the running turn; false when the agent holds no such request
   * (answered already, or its turn is over), and nothing is sent to the agent then.
   */
  answer(requestId: string, optionId: string, verify?: AnswerVerification): Promise<boolean>;
  /** Ends the agent process (its whole process tree); a later `send` picks the session up. */
  stop(): Promise<void>;
  /** Reattaches to a stored driver session; false when it cannot be resumed. */
  resume(sessionId: string, opts: DriverSessionOptions): Promise<boolean>;
}

/** Turn and request events identify the admitted message, never the CLI's own turn ID. */
export type DriverSink = (e: DriverEvent, turnId?: string) => void;

/** Detects, measures and creates the drivers of the agents on this machine. */
export interface AgentRegistry {
  detect(): Promise<AgentDetection[]>;
  usage(kind: AgentKind): Promise<UsageReport>;
  create(kind: AgentKind, sink: DriverSink): Driver;
  /** Ends every agent process (the daemon exits). */
  close?(): Promise<void>;
}

export const isAgentKind = (x: unknown): x is AgentKind =>
  typeof x === "string" && (AGENT_KINDS as readonly string[]).includes(x);
