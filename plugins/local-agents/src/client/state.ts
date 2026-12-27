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
export type Run = (id: string, payload: Record<string, string | boolean>) => Promise<string | null>;
export const running = (d: Device) => d.online && d.setupState === "running";
export function state(d: Device, a: AgentView): State {
  if (!d.online) return "offline";
  if (!running(d) || a.status === "unknown" || a.found === null) return "checking";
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
  | { status: "unavailable" | "pending" }
  | { status: "unsupported"; reason: "format" | "login" | "other" }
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
  // Provider errors can contain private text. Only classify known, static reasons.
  if (usage.unsupported !== undefined) {
    const reason = usage.unsupported;
    if (reason === "Antigravity usage format has not been verified.")
      return { status: "unsupported", reason: "format" };
    if (
      reason === "Codex reported no usage limits for this login." ||
      reason === "Claude Code reported no usage windows for this login." ||
      reason ===
        "Claude Code reports no plan limits for this login (an API key or a cloud provider has none)."
    )
      return { status: "unsupported", reason: "login" };
    return { status: "unsupported", reason: "other" };
  }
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

export interface Entry {
  d: Device;
  a: AgentView;
  s: State;
  quota: Quota;
  now: number;
}
// Device order follows the owner's list. Tool order never depends on a probe or a preference.
const order: Kind[] = ["codex", "claude", "agy", "copilot", "kimi", "qwen"];
export function entries(devices: Device[], reports: UsageView[], now: number): Entry[] {
  return devices.flatMap((d) =>
    d.agents
      .filter(
        (a) =>
          a.found ||
          a.unavailable ||
          !a.showInPicker ||
          a.defaults.model ||
          a.defaults.effort ||
          (a.defaults.mode && a.defaults.mode !== a.defaultMode),
      )
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
      .map((a) => {
        const s = state(d, a);
        const usage =
          a.checkedAt && a.showInPicker && canStart(s)
            ? reports.find(
                (u) =>
                  u.deviceId === d.deviceId && u.kind === a.kind && u.inventoryAt === a.checkedAt,
              )
            : undefined;
        return { a, d, s, quota: quota(usage, now), now };
      }),
  );
}
