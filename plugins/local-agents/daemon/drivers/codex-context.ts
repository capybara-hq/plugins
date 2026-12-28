// A terminal can only carry a measurement from its own acknowledged provider turn.
// "discard" prevents a racing update from restoring a cancelled or failed turn's sample.
export type CodexSample = Readonly<{ used: number; total: number }> | "discard" | undefined;

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key))
    return;
  return (value as Record<string, unknown>)[key];
}

function measured(usage: unknown): CodexSample {
  const used = field(field(usage, "last"), "totalTokens");
  const total = field(usage, "modelContextWindow");
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total <= 0) return;
  return Object.freeze({ used, total });
}

export function observeContext(
  active: { sample?: CodexSample; threadId?: string | undefined; acknowledgedId?: string },
  method: string,
  params: Record<string, unknown>,
  threadId: string | undefined,
): CodexSample {
  if (active.threadId !== threadId) return "discard";
  const { sample: prior, acknowledgedId: turnId } = active;
  if (prior === "discard" || !threadId?.trim() || !turnId?.trim()) return prior;
  if (params.threadId !== undefined && params.threadId !== threadId) return prior;
  if (method === "turn/completed") {
    const turn = field(params, "turn");
    if (field(turn, "id") !== turnId) return prior;
    if (
      params.threadId !== threadId ||
      field(turn, "status") !== "completed" ||
      field(turn, "error") != null
    )
      return;
    return prior;
  }
  if (params.turnId !== undefined && params.turnId !== turnId) return prior;
  if (method === "error") return params.willRetry === true ? undefined : "discard";
  if (method === "thread/compacted") return;
  if (
    (method === "item/started" || method === "item/completed") &&
    field(params.item, "type") === "contextCompaction"
  )
    return;
  if (
    method === "thread/tokenUsage/updated" &&
    params.threadId === threadId &&
    params.turnId === turnId
  )
    return measured(params.tokenUsage);
  return prior;
}
