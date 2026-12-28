import { randomUUID } from "node:crypto";
import { stageEvent } from "../../events/effects.js";
import { type CollabDb, effectsOf } from "../../store/db.js";
import type { Actor, Decision, Item, Project, Status } from "../../store/types.js";
import { assignmentDiffers, resolveDefaultAssignment } from "../assignment.js";
import {
  cancelWithReport,
  GATE_APPROVE,
  GATE_REJECT,
  gateAssignmentMatches,
  recipientsOf,
  requireHooks,
} from "../decision-state.js";
import { actorJson, addActivity, writeItem } from "../internal.js";
import { categoryOf, type MoveOptions } from "./shared.js";

/** Creates (or returns the open) gate decision for moving the item into `to`. */
export async function requestGate(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  project: Project,
  item: Item,
  statuses: Status[],
  to: Status,
  addressing: { addressee: string; confirmers: string[] },
  opts: MoveOptions,
): Promise<Decision> {
  const open = await tx
    .selectFrom("decisions")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("item_id", "=", item.id)
    .where("kind", "=", "gate")
    .where("state", "=", "open")
    .where("gate_target", "=", to.key)
    .where("gate_from", "=", item.status_key)
    .executeTakeFirst();
  const target = await resolveDefaultAssignment(tx, orgId, project.id, to, opts.agentAllowed);
  const assignment =
    target && assignmentDiffers(item, target)
      ? { accountId: target.accountId, agentId: target.agentId }
      : null;
  if (open && gateAssignmentMatches(open, assignment)) return open;
  const after = await writeItem(tx, orgId, item, {});
  if (open) {
    await cancelWithReport(tx, orgId, actor, open, after, "assignment_changed", opts.decisions);
  }
  let handoff = "";
  if (assignment) {
    const { ctx } = effectsOf(tx);
    const person = await ctx.people
      .get({ orgId, accountIds: [assignment.accountId] })
      .then((people) => people[0]?.name)
      .catch(() => undefined);
    const member = person
      ? `${person.slice(0, 100)} (${assignment.accountId})`
      : assignment.accountId;
    handoff = assignment.agentId
      ? ` This assigns the item to ${member} with agent ${assignment.agentId}.`
      : ` This assigns the item to ${member} without an agent.`;
  }
  const key = `${project.key}-${item.number}`;
  const id = randomUUID();
  const decision = await tx
    .insertInto("decisions")
    .values({
      id,
      org_id: orgId,
      item_id: item.id,
      kind: "gate",
      asker: actorJson(actor),
      addressee_account_id: addressing.addressee,
      addressees: recipientsOf({
        addressee: addressing.addressee,
        answerers: addressing.confirmers,
      }),
      question: `Move ${key} "${item.title}" to "${to.name_en}"?${handoff}`,
      options: JSON.stringify([
        { id: GATE_APPROVE, label: "Approve", assignment },
        { id: GATE_REJECT, label: "Reject" },
      ]),
      blocking: true,
      gate_target: to.key,
      gate_from: item.status_key,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await requireHooks(opts.decisions, "a gate request").created(tx, decision, after, project);
  await addActivity(tx, orgId, item.id, actor, "gate_requested", {
    to: to.key,
    decisionId: decision.id,
    addressee: addressing.addressee,
  });
  await stageEvent(tx, orgId, "gate.requested", after, {
    actor,
    projectKey: project.key,
    statusCategory: categoryOf(statuses, item.status_key),
    detail: { toStatus: to.name_en },
  });
  return decision;
}
