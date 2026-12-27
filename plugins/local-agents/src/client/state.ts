import type { AgentView, DeviceView, UsageView, UsageWindowView } from "../page-types.js";
import { USAGE_REFRESH_MS } from "../page-types.js";
export type Kind = AgentView["kind"];
export type Device = DeviceView;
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
const HISTORY_LIMIT_MS = 30 * 60_000;

type Quota =
  | { status: "unavailable" | "unsupported" | "pending" }
  | { status: "unavailable"; expiresAt: number }
  | {
      status: "current" | "historical";
      usage: UsageView;
      rows: UsageWindowView[];
      expiresAt: number;
    };

// UTC resets may omit milliseconds when the timestamp is an exact second.
// Date.parse alone accepts partial dates and rolls impossible days forward.
function timestamp(iso: string) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return NaN;
  const canonical = new Date(time).toISOString();
  return iso === canonical || iso === canonical.replace(".000Z", "Z") ? time : NaN;
}

function quota(usage: UsageView | undefined, now: number): Quota {
  if (!usage) return { status: "unavailable" };
  if (usage.unsupported !== undefined) return { status: "unsupported" };
  const fetched = timestamp(usage.fetchedAt);
  const age = now - fetched;
  if (!Number.isFinite(age) || age < 0) return { status: "unavailable" };
  if (age > HISTORY_LIMIT_MS) return { status: "pending" };
  const current = age <= USAGE_REFRESH_MS;
  let expiresAt = fetched + (current ? USAGE_REFRESH_MS : HISTORY_LIMIT_MS) + 1;
  const rows: UsageWindowView[] = [];
  for (const row of usage.windows ?? []) {
    const p = row.leftPercent;
    if (!Number.isFinite(p) || p < 0 || p > 100) continue;
    if (row.resetsAt !== null) {
      const reset = timestamp(row.resetsAt);
      if (!(reset > now)) continue;
      expiresAt = Math.min(expiresAt, reset);
    }
    rows.push(row);
  }
  if (!rows.length) return { status: "unavailable", expiresAt: fetched + HISTORY_LIMIT_MS + 1 };
  rows.sort((a, b) => a.leftPercent - b.leftPercent);
  return { status: current ? "current" : "historical", usage, rows, expiresAt };
}

function remaining({ quota }: Entry) {
  return quota.status === "current" ? (quota.rows[0]?.leftPercent ?? 101) : 101;
}
export interface Entry {
  d: Device;
  a: AgentView;
  s: State;
  quota: Quota;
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
          return { a, d, s: state(d, a), quota: quota(usage, now), now };
        }),
    )
    .sort(
      (x, y) =>
        rank(x) - rank(y) ||
        remaining(x) - remaining(y) ||
        title(x.d, x.a).localeCompare(title(y.d, y.a)),
    );
}
