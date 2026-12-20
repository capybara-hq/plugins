import { createHash } from "node:crypto";
import {
  canonicalLocalAgentMode,
  type LocalAgentModeSpec,
  localAgentSpecs,
} from "@capybara-hq/plugin-sdk";
import { type AgentKind, isAgentKind } from "../protocol.js";

export function modeChoices(kind: AgentKind) {
  const agent = localAgentSpecs().find((s) => s.kind === kind);
  if (!agent) throw Error("Unsupported local agent.");
  return agent.modes.map(({ id }) => ({ id, label: id }));
}

/** Reject any SDK field that this driver cannot apply. Keep the immutable SDK object intact. */
export function driverMode(kind: string, id: string): LocalAgentModeSpec {
  if (!isAgentKind(kind)) throw Error("Unsupported local agent.");
  const mode = localAgentSpecs()
    .find((s) => s.kind === kind)
    ?.modes.find((m) => m.id === id);
  if (!mode) throw Error("Unsupported mode for this agent.");
  const { native } = mode;
  const { launchArgs, settings, sessionMode } = native;
  const supported = Object.keys(native).every((k) =>
    ["launchArgs", "sessionMode", "settings"].includes(k),
  );
  if (!supported || !Array.isArray(launchArgs) || launchArgs.some((a) => !a.trim()))
    throw Error("Unsupported native mapping.");
  if (kind === "codex") {
    if (
      launchArgs.length ||
      sessionMode !== undefined ||
      !settings?.approvalPolicy ||
      !settings.sandbox ||
      Object.keys(settings).length !== 2
    )
      throw Error("Unsupported Codex mapping.");
  } else if (
    settings !== undefined ||
    (kind === "claude" && sessionMode !== undefined) ||
    (!launchArgs.length && !sessionMode?.trim())
  ) {
    throw Error("Unsupported native mapping.");
  }
  return mode;
}
export function mappingDigest(kind: AgentKind, mode: LocalAgentModeSpec) {
  return createHash("sha256")
    .update(canonicalLocalAgentMode(kind, mode.id, mode.tier, mode.native))
    .digest("hex");
}
