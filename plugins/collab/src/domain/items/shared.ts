import type { CollabDb } from "../../store/db.js";
import type { Actor, Item, Status } from "../../store/types.js";
import type { AgentAllowed, DefaultAssignee } from "../assignment.js";
import type { DecisionHooks } from "../decision-state.js";
import { addActivity } from "../internal.js";
import { defaultAssignmentOf } from "../workflow.js";

/** Options of the writes that may apply a status's default assignment. */
export interface MoveOptions {
  /** Drops a default agent the member may not use (see {@link AgentAllowed}). */
  agentAllowed?: AgentAllowed;
  /** Checks the resolved default before applying it in this mutation. */
  checkDefaultAssignment?: (target: DefaultAssignee | null, status: Status, item?: Item) => void;
  /**
   * The jobs owed for decisions the write opens (a gate request), re-addresses (a reassignment
   * changed the confirmer) or cancels (a move made a gate stale). Required whenever that happens:
   * the write refuses without them (`requireHooks`).
   */
  decisions?: DecisionHooks;
  /**
   * A person who is not the gate's confirmer asks the confirmer (a gate decision, as an agent's
   * move does) instead of being refused with `gated` (the board's drop into a locked column).
   */
  requestGate?: boolean;
}

export function categoryOf(statuses: Status[], key: string): Status["category"] {
  return statuses.find((s) => s.key === key)?.category ?? "todo";
}

/** Records that a default assignment left out an agent the member can no longer use. */
export async function noteDroppedAgent(
  tx: CollabDb,
  orgId: string,
  itemId: string,
  actor: Actor,
  assignee: DefaultAssignee,
): Promise<void> {
  await addActivity(tx, orgId, itemId, actor, "default_agent_dropped", {
    accountId: assignee.accountId,
    agentId: assignee.droppedAgentId,
    reason: "the member can no longer use this agent",
  });
}

/**
 * A default assignment that matches no member or several: the item keeps its assignment and the
 * project owner is asked to pick (an inbox notice owed by this entry, see notices.ts).
 */
export async function noteUnresolvedHandoff(
  tx: CollabDb,
  orgId: string,
  itemId: string,
  actor: Actor,
  status: Status,
): Promise<void> {
  const rule = defaultAssignmentOf(status);
  if (!rule || !(rule.functionLabel || rule.accountId)) return;
  await addActivity(tx, orgId, itemId, actor, "handoff_unresolved", {
    status: status.key,
    ...(rule.functionLabel ? { functionLabel: rule.functionLabel } : {}),
    ...(rule.accountId ? { accountId: rule.accountId } : {}),
  });
}
