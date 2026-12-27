import type { ChoiceOption, UsageReport, UsageWindow } from "../protocol.js";
import { checkChoices, LaunchError } from "./base.js";
import { isoTime, type JsonRpcPeer, percent } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

/** A missing field is inconclusive. Custom providers need no OpenAI account. */
export function codexLogin(account: Json | undefined): boolean | null {
  if (obj(account?.account)) return true;
  if (account?.account !== null || typeof account.requiresOpenaiAuth !== "boolean") return null;
  return !account.requiresOpenaiAuth;
}

export async function codexCapabilities(peer: JsonRpcPeer, timeoutMs: number, listModels: boolean) {
  const [account, list] = await Promise.all([
    peer.request<Json>("account/read", {}, timeoutMs).catch(() => undefined),
    listModels
      ? peer.request<Json>("model/list", { limit: 100 }, timeoutMs).catch(() => undefined)
      : undefined,
  ]);
  const loggedIn = codexLogin(account);
  const models: ChoiceOption[] = [];
  const efforts = new Set<string>();
  for (const raw of Array.isArray(list?.data) ? list.data : []) {
    const m = obj(raw);
    const id = str(m?.model) ?? str(m?.id);
    if (m === undefined || id === undefined || m.hidden === true) continue;
    const model: ChoiceOption = { id, label: str(m.displayName) ?? id };
    if (Array.isArray(m.supportedReasoningEfforts)) {
      const levels = new Set<string>();
      for (const e of m.supportedReasoningEfforts) {
        const effort = str(obj(e)?.reasoningEffort);
        if (effort) levels.add(effort);
      }
      model.efforts = [...levels];
      for (const effort of levels) efforts.add(effort);
    }
    models.push(model);
  }
  return { loggedIn, models, efforts: [...efforts] };
}

/** A successful turn alone says nothing about whether the thread has a rollout. */
export function threadStorage(result: unknown, id: string, cwd: string) {
  const response = obj(result);
  const thread = obj(response?.thread);
  if (!thread || thread.id !== id || response?.cwd !== cwd || thread.cwd !== cwd) return undefined;
  if (thread.ephemeral === true && thread.path == null) return "new_conversation";
  const path = str(thread.path);
  if (thread.ephemeral !== false || !path?.startsWith("/") || path.includes("\0")) return undefined;
  if (
    path
      .slice(1)
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  )
    return undefined;
  return "attempt";
}

export function checkThreadModel(
  opts: { model?: string; effort?: string },
  model: string | undefined,
  offered: Awaited<ReturnType<typeof codexCapabilities>>,
) {
  if (!model || (opts.model !== undefined && model !== opts.model))
    throw new LaunchError(
      "Could not confirm the Codex thread model. Rescan the device and choose again.",
      "invalid_config",
    );
  checkChoices({ ...opts, model }, offered);
}

function windowName(mins: number | null): { id: string; label: string } {
  if (mins === 300) return { id: "5h", label: "5-hour limit" };
  if (mins === 10080) return { id: "weekly", label: "Weekly limit" };
  if (mins === null || mins <= 0) return { id: "limit", label: "Limit" };
  if (mins % 1440 === 0) return { id: `${mins / 1440}d`, label: `${mins / 1440}-day limit` };
  if (mins % 60 === 0) return { id: `${mins / 60}h`, label: `${mins / 60}-hour limit` };
  return { id: `${mins}m`, label: `${mins}-minute limit` };
}

/** Codex's rate limits as its app server reports them (`account/rateLimits/read`). */
export function codexUsageReport(account: Json | undefined, limits: Json): UsageReport {
  const byId = obj(limits.rateLimitsByLimitId);
  const snapshots = (
    byId !== undefined && Object.keys(byId).length > 0 ? Object.values(byId) : [limits.rateLimits]
  )
    .map(obj)
    .filter((s): s is Json => s !== undefined);
  const windows: UsageWindow[] = [];
  let plan: string | undefined;
  for (const s of snapshots) {
    plan ??= str(s.planType);
    const limitId = str(s.limitId);
    const scoped = limitId !== undefined && limitId !== "codex";
    for (const key of ["primary", "secondary"]) {
      const w = obj(s[key]);
      if (w === undefined || typeof w.usedPercent !== "number") continue;
      const name = windowName(
        typeof w.windowDurationMins === "number" ? w.windowDurationMins : null,
      );
      windows.push({
        id: scoped ? `${limitId}-${name.id}` : name.id,
        label: scoped ? `${name.label} (${str(s.limitName) ?? limitId})` : name.label,
        usedPercent: percent(w.usedPercent),
        resetsAt: isoTime(w.resetsAt),
      });
    }
  }
  if (windows.length === 0)
    return { unsupported: true, reason: "Codex reported no usage limits for this login." };
  const acc = obj(account?.account);
  plan ??= str(acc?.planType);
  const email = str(acc?.email);
  return {
    windows,
    ...(plan !== undefined && { plan }),
    ...(email !== undefined && { account: email }),
  };
}
