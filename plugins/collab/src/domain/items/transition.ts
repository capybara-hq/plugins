import type { Updateable } from "kysely";
import { stageEvent } from "../../events/effects.js";
import { type CollabDb, mutate } from "../../store/db.js";
import type { Actor, Decision, Item, ItemsTable, Project, Status } from "../../store/types.js";
import { requireRole } from "../access.js";
import { assignmentDiffers, recordAssignment, resolveDefaultAssignment } from "../assignment.js";
import {
  cancelQuestionsOfClosedItem,
  cancelStaleGates,
  gateConfirmers,
  readdressOpen,
} from "../decision-state.js";
import { CollabError } from "../errors.js";
import {
  addActivity,
  checkVersion,
  isAgent,
  loadItem,
  loadProject,
  writeItem,
} from "../internal.js";
import { checkTransition, gateOf, isClosed, statusesForType } from "../workflow.js";
import { requestGate } from "./gate.js";
import { categoryOf, type MoveOptions, noteDroppedAgent, noteUnresolvedHandoff } from "./shared.js";

/** The parent auto-move (Global Constraints): a parent here moves on when every child is closed. */
const PARENT_WORKING_STATUS = "in_progress";
const PARENT_ACCEPTANCE_STATUS = "acceptance";
/** After the auto-move into acceptance, the gated move to this status is requested at once. */
const PARENT_DONE_STATUS = "done";

/**
 * Moves the item into `to` (already checked against the workflow and the gate): the status, the
 * close time, the status's default assignment, the activity and the events; then the parent
 * auto-move: of its parent when the item closed, of itself when it entered the working status.
 */
async function moveItem(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  project: Project,
  item: Item,
  statuses: Status[],
  to: Status,
  auto: boolean,
  opts: MoveOptions,
): Promise<Item> {
  const fromCategory = categoryOf(statuses, item.status_key);
  const set: Updateable<ItemsTable> = { status_key: to.key };
  if (isClosed(to.category) && !isClosed(fromCategory)) set.closed_at = new Date();
  if (!isClosed(to.category)) set.closed_at = null;
  const handoff = await resolveDefaultAssignment(tx, orgId, project.id, to, opts.agentAllowed);
  const assignment = handoff && assignmentDiffers(item, handoff) ? handoff : null;
  opts.checkDefaultAssignment?.(assignment, to, item);
  if (assignment) {
    set.responsible_account_id = assignment.accountId;
    set.executing_agent_id = assignment.agentId;
  }
  const after = await writeItem(tx, orgId, item, set);
  if (!handoff) await noteUnresolvedHandoff(tx, orgId, item.id, actor, to);
  await addActivity(tx, orgId, item.id, actor, "status_changed", {
    from: item.status_key,
    to: to.key,
    ...(auto ? { auto: true } : {}),
  });
  if (handoff?.droppedAgentId) await noteDroppedAgent(tx, orgId, item.id, actor, handoff);
  const base = { actor, projectKey: project.key, statusCategory: to.category };
  const fromName = statuses.find((s) => s.key === item.status_key)?.name_en ?? item.status_key;
  await stageEvent(tx, orgId, "item.status_changed", after, {
    ...base,
    changedFields: ["status"],
    detail: { fromStatus: fromName, toStatus: to.name_en },
  });
  if (isClosed(to.category) && !isClosed(fromCategory)) {
    await stageEvent(tx, orgId, "item.closed", after, {
      ...base,
      detail: { toStatus: to.name_en },
    });
  }
  await recordAssignment(tx, orgId, actor, item, after, base);
  await cancelStaleGates(tx, orgId, actor, after, opts.decisions);
  if (isClosed(to.category) && !isClosed(fromCategory)) {
    await cancelQuestionsOfClosedItem(tx, orgId, actor, after, opts.decisions);
  }
  await readdressOpen(tx, orgId, { itemId: after.id }, opts.decisions);
  if (isClosed(to.category) && after.parent_id) {
    await advanceParent(tx, orgId, actor, after.parent_id, opts);
  }
  if (to.key === PARENT_WORKING_STATUS && (await advanceParent(tx, orgId, actor, after.id, opts))) {
    // The auto-move changed this item again: hand the caller its current version.
    return loadItem(tx, orgId, after.id);
  }
  return after;
}

/**
 * The parent auto-move: a parent in "in_progress" whose children are all closed (done or
 * canceled) moves to "acceptance", through the workflow like any move: skipped when the workflow
 * does not allow it, a gate request to the confirmer when "acceptance" is gated. The parent row
 * is locked first, so two children closing at once cannot both miss each other. Returns whether
 * the parent was written (moved, or a gate requested).
 */
async function advanceParent(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  parentId: string,
  opts: MoveOptions,
): Promise<boolean> {
  const parent = await tx
    .selectFrom("items")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", parentId)
    .forUpdate()
    .executeTakeFirst();
  if (!parent || parent.status_key !== PARENT_WORKING_STATUS) return false;
  const statuses = await statusesForType(tx, orgId, parent.project_id, parent.type);
  const acceptance = statuses.find((s) => s.key === PARENT_ACCEPTANCE_STATUS);
  if (!acceptance) return false;
  const from = statuses.find((s) => s.key === parent.status_key);
  if (from?.next_keys && !from.next_keys.includes(acceptance.key)) return false;
  const children = await tx
    .selectFrom("items as i")
    .leftJoin("item_types as t", (j) =>
      j.onRef("t.project_id", "=", "i.project_id").onRef("t.key", "=", "i.type"),
    )
    .leftJoin("statuses as s", (j) =>
      j.onRef("s.workflow_id", "=", "t.workflow_id").onRef("s.key", "=", "i.status_key"),
    )
    .select(["i.id", "s.category"])
    .where("i.org_id", "=", orgId)
    .where("i.parent_id", "=", parentId)
    .execute();
  if (children.length === 0) return false;
  if (!children.every((c) => c.category !== null && isClosed(c.category))) return false;
  const project = await loadProject(tx, orgId, parent.project_id);
  const gate = gateOf(acceptance);
  // A gated auto-move always opens a decision, even when the actor is the confirmer: acceptance
  // stays an explicit act.
  if (gate) {
    const addressing = await gateConfirmers(tx, orgId, project, parent, gate);
    await requestGate(tx, orgId, actor, project, parent, statuses, acceptance, addressing, opts);
    return true;
  }
  const moved = await moveItem(tx, orgId, actor, project, parent, statuses, acceptance, true, opts);
  // Only directed events reach an item's conversation, so nobody would hear of the auto-move:
  // the acceptance itself is requested from its confirmer right away (when it is gated).
  const done = statuses.find((s) => s.key === PARENT_DONE_STATUS);
  const doneGate = done ? gateOf(done) : null;
  const allowed = !acceptance.next_keys || acceptance.next_keys.includes(PARENT_DONE_STATUS);
  if (done && doneGate && allowed && moved.status_key === acceptance.key) {
    const addressing = await gateConfirmers(tx, orgId, project, moved, doneGate);
    await requestGate(tx, orgId, actor, project, moved, statuses, done, addressing, opts);
  }
  return true;
}

/**
 * Moves the item to `toStatus` at the caller's version. Into a gated status: an agent gets a gate
 * decision addressed to the confirmer (the item stays); the confirmer, a person, moves it; any
 * other person gets `gated`, or with `opts.requestGate` a gate decision like an agent.
 */
export async function transition(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  version: number,
  toStatus: string,
  opts: MoveOptions = {},
): Promise<{ item: Item } | { gate: Decision }> {
  return mutate(db, (tx) => transitionIn(tx, orgId, actor, itemId, version, toStatus, opts));
}

/** {@link transition} inside the caller's transaction (a gate decision's approval uses it). */
export async function transitionIn(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  version: number,
  toStatus: string,
  opts: MoveOptions = {},
): Promise<{ item: Item } | { gate: Decision }> {
  const item = await loadItem(tx, orgId, itemId);
  await requireRole(tx, orgId, actor.accountId, item.project_id, "write");
  checkVersion(item, version);
  const project = await loadProject(tx, orgId, item.project_id);
  const statuses = await statusesForType(tx, orgId, item.project_id, item.type);
  const to = checkTransition(statuses, item.status_key, toStatus);
  const gate = gateOf(to);
  if (gate) {
    const addressing = await gateConfirmers(tx, orgId, project, item, gate);
    const { confirmers } = addressing;
    if (isAgent(actor) || (opts.requestGate && !confirmers.includes(actor.accountId))) {
      return {
        gate: await requestGate(tx, orgId, actor, project, item, statuses, to, addressing, opts),
      };
    }
    if (!confirmers.includes(actor.accountId)) {
      throw new CollabError(
        "gated",
        `Moving to "${to.name_en}" needs confirmation by ${confirmers.join(", ")}. Ask them to move it.`,
      );
    }
  }
  return { item: await moveItem(tx, orgId, actor, project, item, statuses, to, false, opts) };
}
