import {
  localAgentModePolicy,
  localAgentSpecs,
  type PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind } from "../daemon/protocol.js";
import { restarting } from "./device-link.js";
import { effortsFor } from "./efforts.js";
import { detectionTime } from "./mirror.js";
import { SERVICE } from "./service.js";
import type { AddedAgent, AgentDefaults, DeviceState } from "./store.js";

export interface DiscoveryDevice {
  device: PersonalDeviceView;
  state: DeviceState | undefined;
  starting: boolean;
  dialog?: "pending" | "expired" | undefined;
}

export function canDetect({ device, state, starting }: DiscoveryDevice): boolean {
  const starts = device.hostServiceStarts.filter((s) => s.service === SERVICE);
  return (
    device.online &&
    device.hostServices === true &&
    !restarting(device) &&
    !starting &&
    !state?.blocked &&
    starts.length === 1 &&
    starts[0]?.state === "running"
  );
}

// The store checks age at receipt. A valid observation remains useful until
// superseded, but a missing timestamp or an impossible clock is inconclusive.
function hasInventory(state: DeviceState | undefined, at: number): boolean {
  if (!state?.detect || !state.detectExpiresAt) return false;
  return !state.detect.length || detectionTime(state.detect, at) !== undefined;
}

export function readiness(d: AgentDetection | undefined): boolean | null {
  if (!d) return null;
  if (!d.installed || d.outdated || d.unavailable || d.loggedIn === false) return false;
  return d.loggedIn === true ? true : null;
}

/** Offer only SDK modes on this device. The personal default also works on incomplete reports. */
function modesFor(kind: AgentKind, d: AgentDetection | undefined, saved: string | undefined) {
  const policy = localAgentSpecs().find((s) => s.kind === kind);
  const choices = d?.modes ?? [];
  const modes = choices.filter(
    (m, i) =>
      policy?.modes.some((p) => p.id === m.id) &&
      choices.findIndex((other) => other.id === m.id) === i,
  );
  if (!d && saved && policy?.modes.some((p) => p.id === saved))
    modes.push({ id: saved, label: saved });
  if (saved && modes.some((m) => m.id === saved)) return { mode: saved, modes };
  const { mode } = localAgentModePolicy(kind, "person");
  if (!modes.some((m) => m.id === mode)) modes.push({ id: mode, label: mode });
  return { mode, modes };
}

export function validChoices(d: AgentDetection, choices: AgentDefaults): boolean {
  const { model, effort, mode } = choices;
  if (model !== undefined && !d.models.some((m) => m.id === model)) return false;
  if (effort !== undefined && !effortsFor(d, model).includes(effort)) return false;
  return mode === undefined || modesFor(d.kind, d, undefined).modes.some((m) => m.id === mode);
}

/** Inputs come from one owner-scoped read. A preference cannot establish installation. */
export function selectAgent(
  source: DiscoveryDevice,
  kind: AgentKind,
  preferences: AddedAgent[],
  at: number,
) {
  const { device, state } = source;
  const preference = preferences.find((p) => p.deviceId === device.deviceId && p.kind === kind);
  const detected = state?.detect?.find((d) => d.kind === kind);
  const defaults = { ...preference?.defaults };
  if (detected && !detected.models.some((m) => m.id === defaults.model)) delete defaults.model;
  if (
    detected &&
    defaults.effort &&
    !effortsFor(detected, defaults.model).includes(defaults.effort)
  )
    delete defaults.effort;
  const { mode, modes } = modesFor(kind, detected, defaults.mode);
  defaults.mode = mode;
  const known = hasInventory(state, at);
  const eligible = canDetect(source);
  const available = eligible && known;
  let ready: boolean | null = false;
  if (!device.online || restarting(device)) ready = null;
  else if (available) ready = readiness(detected);
  const installed = detected?.installed === true;
  const offlinePreference = !device.online && state?.detect == null && preference !== undefined;
  return {
    detected,
    defaults,
    modes,
    ready,
    known,
    visible: preference?.showInPicker !== false && (installed || offlinePreference),
    awaitingDetection: eligible && !known,
    launchable: available && installed && ready !== false,
  };
}
