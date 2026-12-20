import type { AgentView, DeviceView, UsageView, UsageWindowView } from "../page-types.js";
import { USAGE_REFRESH_MS } from "../page-types.js";
export type Kind = AgentView["kind"];
export type Device = DeviceView & { lastSeenAt?: string | null; serviceVersion?: string | null };
export type State =
  | "ready"
  | "signedOut"
  | "unknown"
  | "update"
  | "untested"
  | "missing"
  | "offline"
  | "checking";
export type Run = (
  id: string,
  payload: Record<string, string | boolean | string[]>,
) => Promise<string | null>;
export const busy = (d: Device) =>
  !!(
    d.starting ||
    d.restarting ||
    d.step ||
    d.serviceState === "waiting" ||
    d.serviceState === "denied"
  );
export function state(d: Device, a: AgentView): State {
  if (!d.online) return "offline";
  if (busy(d) || a.status === "unknown" || a.found === null) return "checking";
  if (!a.found || a.unavailable) return "missing";
  if (a.outdated) return "update";
  if (a.loggedIn === false) return "signedOut";
  if (a.status !== "ready") return "checking";
  if (a.versionStatus && a.versionStatus !== "verified") return "untested";
  return a.loggedIn === null || a.loginHint ? "unknown" : "ready";
}
export function canStart(s: State) {
  return s === "ready" || s === "untested" || s === "unknown";
}
export const key = (d: Device, a: AgentView) => ({ deviceId: d.deviceId, kind: a.kind });
export const title = (d: Device, a: AgentView) => `${a.label} · ${d.name}`;
export const startPath = (d: Device, a: AgentView) =>
  "/?agent=" +
  encodeURIComponent(`target:local-agents:${a.kind}`) +
  "&deviceId=" +
  encodeURIComponent(d.deviceId);
export const stamp = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
// Match the device usage refresh interval. A real zero is a valid reading.
export function windows(u: UsageView | undefined, now: number) {
  if (!u || u.unsupported || !(Date.parse(u.fetchedAt) >= now - USAGE_REFRESH_MS)) return [];
  return (u.windows ?? [])
    .filter(
      (w) =>
        Number.isFinite(w.leftPercent) && (w.resetsAt === null || Date.parse(w.resetsAt) > now),
    )
    .sort((a, b) => a.leftPercent - b.leftPercent);
}
export interface Entry {
  d: Device;
  a: AgentView;
  s: State;
  usage: UsageView | undefined;
  rows: UsageWindowView[];
  now: number;
}
function rank({ a, s }: Entry) {
  if (!a.showInPicker) return 3;
  if (s === "ready") return 0;
  return ["signedOut", "update", "untested", "missing"].includes(s) ? 1 : 2;
}
export function entries(devices: Device[], reports: UsageView[], now: number): Entry[] {
  return devices
    .flatMap((d) =>
      d.agents
        .filter((a) => a.status !== "not_added")
        .map((a) => {
          const usage = d.online
            ? reports.find((u) => u.deviceId === d.deviceId && u.kind === a.kind)
            : undefined;
          return { a, d, s: state(d, a), usage, rows: windows(usage, now), now };
        }),
    )
    .sort(
      (x, y) =>
        rank(x) - rank(y) ||
        (x.rows[0]?.leftPercent ?? 101) - (y.rows[0]?.leftPercent ?? 101) ||
        title(x.d, x.a).localeCompare(title(y.d, y.a)),
    );
}
