// ACP session settings (model, effort, mode) and mode-drift policy checks.

import type { LocalAgentModeSpec } from "@capybara-hq/plugin-sdk";
import type { AgentKind } from "../../protocol.js";
import { current, type Json, obj, settingOptions, str, verifyConfig } from "../acp-settings.js";
import { LaunchError } from "../base.js";
import type { JsonRpcPeer } from "../process.js";
import { type AcpCall, REQUEST_TIMEOUT_MS } from "./protocol.js";

const MODE_TIERS = ["read-only", "ask", "edits", "auto", "full"] as const;

export function checkFlagOnlyMode(
  modes: readonly LocalAgentModeSpec[],
  admittedMode: LocalAgentModeSpec,
  session: Json,
  observed: string | undefined,
): void {
  const actual = current(session);
  // A process-only override may be independent of session modes (agy yolo).
  // When all modes are launch flags, a contradictory reported mode is unsafe.
  const flagsOnly = modes.every((m) => !m.native.sessionMode);
  if (
    (flagsOnly && actual && actual !== admittedMode.id) ||
    (observed && observed !== actual && observed !== admittedMode.id)
  ) {
    throw new LaunchError("The agent did not apply the admitted permission mode.", "mode_rejected");
  }
}

export function classifyModeChange(
  modes: readonly LocalAgentModeSpec[],
  admittedMode: LocalAgentModeSpec,
  normalizedMode: string | undefined,
): "expected" | "restore" | "violation" {
  const expected = admittedMode.native.sessionMode ?? admittedMode.id;
  if (normalizedMode === expected) return "expected";
  const known = modes.find((m) => (m.native.sessionMode ?? m.id) === normalizedMode);
  if (
    !known ||
    MODE_TIERS.indexOf(known.tier) >= MODE_TIERS.indexOf(admittedMode.tier) ||
    !admittedMode.native.sessionMode
  ) {
    return "violation";
  }
  return "restore";
}

export interface ApplySettingDeps {
  kind: AgentKind;
  peer: JsonRpcPeer;
  session: Json;
  sessionId: string | undefined;
  configured: Map<string, string>;
  category: string;
  requested: string;
  call: AcpCall;
  getObserved: () => string | undefined;
  setObserved: (mode: string | undefined) => void;
  clearCommands: () => void;
}

export async function applyAcpSetting(deps: ApplySettingDeps): Promise<void> {
  const {
    kind,
    peer,
    session,
    sessionId,
    configured,
    category,
    requested,
    call,
    getObserved,
    setObserved,
    clearCommands,
  } = deps;
  const { option, offered, value } = settingOptions(kind, session, category, requested);
  if (!offered.includes(value)) {
    throw new LaunchError(
      `this session does not offer the ${category} "${value}" (it offers ${offered.join(", ")}).`,
      category === "mode" ? "mode_rejected" : "invalid_config",
    );
  }
  const args = { sessionId };
  const changesScope = (category === "mode" ? getObserved() : option?.currentValue) !== value;
  if (changesScope) clearCommands();
  // Process replies in wire order with notifications, even in a single stdout chunk.
  const observe = (reply: unknown) => {
    if (changesScope) clearCommands();
    const snapshot = obj(reply) ?? {};
    if (Array.isArray(snapshot.configOptions)) session.configOptions = snapshot.configOptions;
    const mode = current(snapshot);
    if (mode !== undefined) setObserved(mode);
  };
  if (option) {
    if (!str(option.id)) throw new LaunchError("Missing config option id.", "invalid_config");
    const result = await call(
      peer,
      "session/set_config_option",
      { ...args, configId: option.id, value },
      REQUEST_TIMEOUT_MS,
      observe,
    );
    configured.set(category, value);
    verifyConfig(result, configured);
    return;
  }
  // Legacy set_mode can acknowledge with {}. Only mode evidence from this
  // write onward describes its effect. Flag-only modes never clear evidence.
  if (category === "mode") setObserved(undefined);
  await call(
    peer,
    `session/set_${category}`,
    { ...args, [`${category}Id`]: value },
    REQUEST_TIMEOUT_MS,
    observe,
  );
}
