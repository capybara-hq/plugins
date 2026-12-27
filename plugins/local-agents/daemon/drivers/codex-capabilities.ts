import type { ChoiceOption } from "../protocol.js";
import { checkChoices, LaunchError } from "./base.js";
import type { JsonRpcPeer } from "./process.js";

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
