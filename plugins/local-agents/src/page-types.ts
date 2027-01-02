// The contract between the local agents page's server half (page.ts: `ctx.ui.query` and
// `ctx.ui.action`) and its client (client/). Types only: the client imports nothing else of the
// server.

import type { LocalAgentTier } from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind } from "../daemon/protocol.js";

/** The `org.page` component id (manifest `ui` and `permissions.ui.components`). */
export const PAGE = "agents";

/** The queries of the page. */
export const QUERY_DEVICES = "devices";
export const QUERY_SETUP_STATUS = "setupStatus";
export const QUERY_USAGE = "usage";

/** Both setup operations accept exactly {deviceId}. Setup never refreshes the fleet. */
export const ACTION_SETUP = "setup";
export type SetupState = "unknown" | "setup" | "waiting" | "restarting" | "blocked" | "running";
export type SetupResult = {
  state: SetupState;
  reason?: "approval" | "denied" | "timeout";
  name?: string;
};
/** Both preference actions require deviceId and kind. Defaults replace only the options. */
export const ACTION_SET_SHOW_IN_PICKER = "setShowInPicker";
export const ACTION_SET_DEFAULTS = "setDefaults";
/** Rescan the tools on exactly one running device with {deviceId}. */
export const ACTION_RESCAN = "rescan";
/** Refresh quota on a running service with {deviceId}, or all running services with {}. */
export const ACTION_REFRESH_USAGE = "refreshUsage";

export interface Text {
  zh: string;
  en: string;
}

/** What the person must do next, as a sentence and (when there is one) the command to run. */
export interface Step {
  reviewDevice?: boolean;
  text: Text;
  command?: string;
}

export interface ChoiceView {
  efforts?: string[];
  id: string;
  label: string;
}

export interface AgentDefaultsView {
  model?: string;
  effort?: string;
  mode?: string;
}

/** One supported agent on a device. Visibility is independent of readiness. */
export interface AgentView {
  kind: AgentKind;
  label: string;
  status: "ready" | "pending" | "unknown";
  /** The version the device reported, when the agent is installed. */
  version?: string;
  /** Whether detect found the agent on the device, null: not known. */
  found: boolean | null;
  showInPicker: boolean;
  minVersion?: string;
  outdated?: boolean;
  /** The reported list excludes the saved model. A missing report is inconclusive. */
  defaultModelUnavailable?: boolean;
  testedUpTo?: string;
  /** Probe time on the device, ISO 8601 UTC. */
  checkedAt?: string;
  executablePath?: string;
  installSource?: AgentDetection["installSource"];
  loggedIn?: boolean | null;
  unavailable?: AgentDetection["unavailable"];
  versionStatus?: AgentDetection["versionStatus"];
  loginHint?: Text;
  step?: Step;
  defaultMode?: string;
  defaults: AgentDefaultsView;
  models: ChoiceView[];
  efforts: string[];
  /** The permission modes; `noPrompts` marks the one that asks no permissions. */
  modes: {
    id: string;
    label: Text;
    noPrompts: boolean;
    tier: LocalAgentTier;
    mayAsk: boolean;
    requiresOwnerReview: boolean;
  }[];
}

export interface DeviceView {
  setupState: SetupState;
  deviceId: string;
  name: string;
  online: boolean;
  /** Last device connection in UTC (ISO 8601), when known. */
  lastSeenAt: string | null;
  /** Version recorded for the agents service at its latest start, when known. */
  serviceVersion: string | null;
  /** Latest start outcome, independent of current connectivity. */
  serviceState?: "waiting" | "denied" | "running";
  /** A step that holds back every agent of the device (consent missing). */
  step?: Step;
  /** A start of the device's service is waiting for the owner on the machine. */
  starting?: boolean;
  restarting?: boolean;
  agents: AgentView[];
}

export interface DevicesResult {
  devices: DeviceView[];
  /** A background probe was asked: the result is newer in a few seconds. */
  refreshing: boolean;
}

export interface UsageWindowView {
  id: string;
  label: string;
  leftPercent: number;
  resetsAt: string | null;
}

/** An agent's usage: windows, or `unsupported` with the reason. */
export interface UsageView {
  /** The tool observation this reading belongs to, matched against AgentView.checkedAt. */
  inventoryAt: string;
  deviceId: string;
  kind: AgentKind;
  windows?: UsageWindowView[];
  plan?: string;
  /** The login email: shown only on this page. */
  account?: string;
  unsupported?: string;
  fetchedAt: string;
}

export interface UsageResult {
  usage: UsageView[];
  refreshing: boolean;
}

export const RESTARTING = {
  zh: "正在重启本地智能体服务…",
  en: "Restarting the local agent service…",
};

/** A usage report older than this is refreshed in the background by a passive read. */
export const USAGE_REFRESH_MS = 10 * 60_000;
