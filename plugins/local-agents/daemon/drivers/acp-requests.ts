import type { AnswerDecision } from "@capybara-hq/plugin-sdk";
import type { RequestPurpose } from "../protocol.js";

// Only expand generic one-shot labels. Keep named choices and scopes as supplied.
export function permissionLabel(
  kind: unknown,
  decision: AnswerDecision,
  optionKind: unknown,
  name: string,
) {
  if (kind === "read" || kind === "edit") {
    if (decision === "allow" && optionKind === "allow_once" && name === "Allow")
      return kind === "read"
        ? { zh: "允许本次读取", en: "Allow read once" }
        : { zh: "允许本次编辑", en: "Allow edit once" };
    if (
      decision === "deny" &&
      optionKind === "reject_once" &&
      (name === "Reject" || name === "Deny")
    )
      return kind === "read"
        ? { zh: "拒绝读取", en: `${name} read` }
        : { zh: "拒绝编辑", en: `${name} edit` };
  }
  return { zh: name, en: name };
}

/** Classify the request after filtering without changing which choices can be made. */
export function acpPurpose(
  call: Record<string, unknown>,
  options: unknown,
  verifiedQuestion: boolean,
  shown: readonly { decision: AnswerDecision }[],
): RequestPurpose {
  if (!Array.isArray(options) || !shown.length) return undefined;
  // The driver may have ignored malformed rows or dropped persistent options.
  // A partial set never establishes an ordinary question.
  if (
    verifiedQuestion &&
    options.length === shown.length &&
    shown.every((o) => o.decision === "choice")
  )
    return "question";
  const input = call.rawInput;
  if (typeof input === "object" && input !== null && "type" in input && input.type === "question")
    return undefined;
  if (shown.some((o) => o.decision === "choice")) return undefined;
  if (
    !options.every((o) =>
      ["allow_once", "allow_always", "reject_once", "reject_always"].includes(o?.kind),
    )
  )
    return undefined;
  if (shown.some((o) => o.decision === "allow" || o.decision === "allow-session"))
    return "approval";
  return undefined;
}
