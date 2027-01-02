// Short-lived Claude Code probe helpers: control requests, model inventory and usage windows.

import type { ChoiceOption, UsageReport, UsageWindow } from "../protocol.js";
import { isoTime, killTree, percent, readLines, spawnAgent, tail, withTimeout } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

/** Arguments of a short Claude Code process that only answers control requests. */
const PROBE_ARGS = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--no-session-persistence",
];

/**
 * Starts Claude Code without a prompt, sends control requests and collects their responses (no
 * model call, no hooks, no MCP servers, nothing saved).
 */
export async function claudeControl(
  file: string,
  requests: Json[],
  opts: { env: Record<string, string | undefined>; cwd: string; timeoutMs: number },
): Promise<Json[]> {
  const proc = spawnAgent(file, PROBE_ARGS, { cwd: opts.cwd, env: opts.env });
  const stderr = tail(proc.stderr);
  const answers: (Json | undefined)[] = requests.map(() => undefined);
  try {
    return await withTimeout(
      new Promise<Json[]>((resolve, reject) => {
        readLines(proc.stdout, (line) => {
          let m: Json | undefined;
          try {
            m = obj(JSON.parse(line));
          } catch {
            return;
          }
          if (m === undefined) return;
          const r = obj(m.response);
          if (m.type !== "control_response" || r === undefined) return;
          const i = Number(/^probe-(\d+)$/.exec(str(r.request_id) ?? "")?.[1]);
          if (!Number.isInteger(i) || i < 0 || i >= answers.length) return;
          if (r.subtype !== "success") {
            reject(new Error(str(r.error) ?? "Claude Code refused the request."));
            return;
          }
          answers[i] = obj(r.response) ?? {};
          if (answers.every((a) => a !== undefined)) resolve(answers as Json[]);
        });
        proc.once("error", reject);
        proc.once("close", (code) =>
          reject(new Error(stderr() || `Claude Code exited (code ${code}) before it answered.`)),
        );
        requests.forEach((request, i) => {
          proc.stdin.write(
            `${JSON.stringify({ type: "control_request", request_id: `probe-${i}`, request })}\n`,
          );
        });
      }),
      opts.timeoutMs,
      "Claude Code did not answer within the time limit.",
    );
  } finally {
    proc.stdin.end();
    await killTree(proc, 1000);
  }
}

/** The models and effort levels the installed Claude Code offers (its `initialize` response). */
export function claudeModels(init: Json): { models: ChoiceOption[]; efforts: string[] } {
  const models: ChoiceOption[] = [];
  const efforts = new Set<string>();
  for (const raw of Array.isArray(init.models) ? init.models : []) {
    const m = obj(raw);
    const id = str(m?.value);
    if (m === undefined || id === undefined) continue;
    const model: ChoiceOption = { id, label: str(m.displayName) ?? id };
    if (Array.isArray(m.supportedEffortLevels)) {
      model.efforts = [
        ...new Set(
          m.supportedEffortLevels.filter((e): e is string => typeof e === "string" && e !== ""),
        ),
      ];
      for (const e of model.efforts) efforts.add(e);
    }
    models.push(model);
  }
  return { models, efforts: [...efforts] };
}

const CLAUDE_WINDOWS: [key: string, id: string, label: string][] = [
  ["five_hour", "5h", "5-hour limit"],
  ["seven_day", "weekly", "Weekly limit"],
  ["seven_day_opus", "weekly-opus", "Weekly limit (Opus)"],
  ["seven_day_sonnet", "weekly-sonnet", "Weekly limit (Sonnet)"],
];

/** Claude Code's plan limits from its `get_usage` (and `initialize` for the account). */
export function claudeUsageReport(init: Json, usage: Json): UsageReport {
  const limits = obj(usage.rate_limits);
  if (usage.rate_limits_available !== true || limits === undefined)
    return {
      unsupported: true,
      reason:
        "Claude Code reports no plan limits for this login (an API key or a cloud provider has none).",
    };
  const windows: UsageWindow[] = [];
  for (const [key, id, label] of CLAUDE_WINDOWS) {
    const w = obj(limits[key]);
    if (w === undefined || typeof w.utilization !== "number") continue;
    windows.push({
      id,
      label,
      usedPercent: percent(w.utilization),
      resetsAt: isoTime(w.resets_at),
    });
  }
  if (windows.length === 0)
    return { unsupported: true, reason: "Claude Code reported no usage windows for this login." };
  const account = obj(init.account);
  const plan = str(usage.subscription_type) ?? str(account?.subscriptionType);
  const email = str(account?.email);
  return {
    windows,
    ...(plan !== undefined && { plan }),
    ...(email !== undefined && { account: email }),
  };
}
