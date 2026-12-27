import type { UiActionResult, UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import { answerAsPerson } from "../../decisions/actions.js";
import { GATE_APPROVE, GATE_REJECT } from "../../domain/decisions.js";
import { type ActionDeps, ActionPayloadError, payloadFields } from "../../ui/actions.js";
import { ITEMS, OPTION_ID, objectOf, optBool, optString, text } from "./shared.js";

/** `gate.confirm`: answers the gate decision (approve moves the item; confirmers only). */
export async function gateConfirm(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { decisionId } = payloadFields(p, { decisionId: "uuid" });
  const approve = optBool(p, "approve");
  if (approve === undefined) throw new ActionPayloadError("approve is missing");
  const row = await deps.db
    .selectFrom("decisions")
    .select("kind")
    .where("org_id", "=", args.orgId)
    .where("id", "=", decisionId)
    .executeTakeFirst();
  if (row?.kind !== "gate") {
    return {
      toast: text("找不到这个确认请求。", "This confirmation request does not exist."),
      invalidate: [...ITEMS],
    };
  }
  const out = await answerAsPerson(
    deps,
    args,
    decisionId,
    {
      optionId: approve ? GATE_APPROVE : GATE_REJECT,
    },
    { quietSuccess: true },
  );
  return { ...out, invalidate: [...ITEMS] };
}

/** `decision.answer`: an option, free text or both (the addressee only). */
export async function decisionAnswer(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { decisionId } = payloadFields(p, { decisionId: "uuid" });
  const optionId = optString(p, "optionId", 32);
  if (optionId !== undefined && !OPTION_ID.test(optionId)) {
    throw new ActionPayloadError("optionId is malformed");
  }
  const answerText = optString(p, "text", 4000);
  const out = await answerAsPerson(
    deps,
    args,
    decisionId,
    {
      ...(optionId !== undefined ? { optionId } : {}),
      ...(answerText !== undefined ? { text: answerText } : {}),
    },
    { quietSuccess: true },
  );
  return { ...out, invalidate: [...ITEMS] };
}
