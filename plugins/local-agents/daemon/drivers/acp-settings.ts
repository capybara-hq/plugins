import { LaunchError } from "../failure.js";
import type { AgentKind } from "../protocol.js";

export type Json = Record<string, unknown>;
export const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
export const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

export function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(obj).filter((v) => v !== undefined) : [];
}
export function config(session: Json, category: string) {
  return list(session.configOptions).find((o) => o.category === category);
}
export function current(session: Json) {
  return str(config(session, "mode")?.currentValue) ?? str(obj(session.modes)?.currentModeId);
}
const COPILOT_MODE_PREFIX = "https://agentclientprotocol.com/protocol/session-modes#";

// Only these two exact Copilot identifiers have SDK equivalents. Never match arbitrary fragments.
export function modeId(kind: AgentKind, id: string | undefined) {
  if (kind === "copilot") {
    if (id === `${COPILOT_MODE_PREFIX}agent`) return "agent";
    if (id === `${COPILOT_MODE_PREFIX}plan`) return "plan";
  }
  return id;
}

/** Resolve an advertised wire value without widening the SDK mode mapping. */
export function settingOptions(
  kind: AgentKind,
  session: Json,
  category: string,
  requested: string,
) {
  const option = config(session, category);
  let offered: Array<string | undefined>;
  if (option) {
    offered = list(option.options)
      .flatMap((item) => (item.options ? list(item.options) : [item]))
      .map((item) => str(item.value));
  } else if (category === "mode") {
    offered = list(obj(session.modes)?.availableModes).map((m) => str(m.id));
  } else if (category === "model") {
    offered = list(obj(session.models)?.availableModels).map((m) => str(m.modelId));
  } else offered = [];
  offered = offered.filter(Boolean);
  const value =
    category === "mode" && !offered.includes(requested)
      ? (offered.find((id) => modeId(kind, id) === requested) ?? requested)
      : requested;
  return { option, offered, value };
}

export function verifyConfig(snapshot: Json, configured: ReadonlyMap<string, string>) {
  for (const [category, value] of configured) {
    if (config(snapshot, category)?.currentValue === value) continue;
    if (category === "mode")
      throw new LaunchError(
        "The agent did not apply the admitted permission mode.",
        "mode_rejected",
      );
    throw new LaunchError(
      "The agent did not apply the selected setting. Rescan the device and choose again.",
      "invalid_config",
    );
  }
}
