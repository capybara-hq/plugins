import { sql, type Updateable } from "kysely";
import { stageEvent } from "../../events/effects.js";
import { type CollabDb, mutate } from "../../store/db.js";
import type { Actor, Item, ItemsTable, Status } from "../../store/types.js";
import { requireRole } from "../access.js";
import { type DefaultAssignee, resolveDefaultAssignment, validateAssignee } from "../assignment.js";
import { checkDueDate, dueDateOf } from "../due.js";
import { CollabError } from "../errors.js";
import { addActivity, checkVersion, loadItem, loadProject, writeItem } from "../internal.js";
import { initialStatus, isClosed, statusesForType } from "../workflow.js";
import { categoryOf, type MoveOptions, noteDroppedAgent, noteUnresolvedHandoff } from "./shared.js";
import {
  checkDescription,
  checkFields,
  checkLabels,
  checkParent,
  checkPriority,
  checkTitle,
} from "./validate.js";

export interface CreateItemInput {
  projectId: string;
  type: string;
  title: string;
  description?: string;
  parentId?: string;
  responsibleAccountId?: string;
  executingAgentId?: string;
  priority?: number;
  labels?: string[];
  /** A calendar day `YYYY-MM-DD`; omitted or null: no due date. */
  dueDate?: string | null;
}

export interface ItemPatch {
  title?: string;
  description?: string;
  priority?: number;
  labels?: string[];
  /** A calendar day `YYYY-MM-DD`; null clears it. */
  dueDate?: string | null;
  parentId?: string | null;
  fields?: Record<string, unknown>;
}

async function resolveInitialAssignee(
  tx: CollabDb,
  orgId: string,
  projectId: string,
  status: Status,
  input: CreateItemInput,
  opts: MoveOptions,
): Promise<DefaultAssignee | null> {
  if (input.responsibleAccountId) {
    await validateAssignee(tx, orgId, projectId, input.responsibleAccountId);
    return { accountId: input.responsibleAccountId, agentId: input.executingAgentId ?? null };
  }
  if (input.executingAgentId) {
    throw new CollabError(
      "invalid_assignee",
      "An executing agent needs a responsible person. Pass responsibleAccountId too.",
    );
  }
  // Entering the first status applies its default assignment, like any later status.
  const assignee = await resolveDefaultAssignment(tx, orgId, projectId, status, opts.agentAllowed);
  if (assignee) opts.checkDefaultAssignment?.(assignee, status);
  return assignee;
}

async function createItemIn(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  input: CreateItemInput,
  opts: MoveOptions,
): Promise<Item> {
  await requireRole(tx, orgId, actor.accountId, input.projectId, "write");
  const project = await loadProject(tx, orgId, input.projectId);
  const title = checkTitle(input.title);
  const description = checkDescription(input.description ?? "");
  const labels = checkLabels(input.labels ?? []);
  const priority = input.priority === undefined ? undefined : checkPriority(input.priority);
  const dueDate = checkDueDate(input.dueDate ?? null);
  const statuses = await statusesForType(tx, orgId, project.id, input.type);
  const status = initialStatus(statuses);
  if (input.parentId) await checkParent(tx, orgId, project.id, input.parentId);

  const assignee = await resolveInitialAssignee(tx, orgId, project.id, status, input, opts);

  // The row lock on the project serializes concurrent creates: each gets its own number.
  const counter = await tx
    .updateTable("projects")
    .set({ next_item_number: sql`next_item_number + 1` })
    .where("org_id", "=", orgId)
    .where("id", "=", project.id)
    .returning("next_item_number")
    .executeTakeFirstOrThrow();
  const item = await tx
    .insertInto("items")
    .values({
      org_id: orgId,
      project_id: project.id,
      number: counter.next_item_number - 1,
      type: input.type,
      title,
      description,
      status_key: status.key,
      requester_account_id: actor.accountId,
      responsible_account_id: assignee?.accountId ?? null,
      executing_agent_id: assignee?.agentId ?? null,
      priority,
      labels,
      due_date: dueDate,
      parent_id: input.parentId ?? null,
      closed_at: isClosed(status.category) ? new Date() : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  // The initial assignment, if any: its notice is owed like an `assigned` entry's (notices.ts).
  await addActivity(tx, orgId, item.id, actor, "created", {
    status: status.key,
    ...(item.responsible_account_id
      ? { to: { accountId: item.responsible_account_id, agentId: item.executing_agent_id } }
      : {}),
  });
  if (assignee?.droppedAgentId) await noteDroppedAgent(tx, orgId, item.id, actor, assignee);
  if (!input.responsibleAccountId && !assignee) {
    await noteUnresolvedHandoff(tx, orgId, item.id, actor, status);
  }
  const base = { actor, projectKey: project.key, statusCategory: status.category };
  await stageEvent(tx, orgId, "item.created", item, {
    ...base,
    detail: { description: item.description },
  });
  if (item.responsible_account_id && item.executing_agent_id) {
    await stageEvent(tx, orgId, "item.assigned", item, {
      ...base,
      audience: { accountId: item.responsible_account_id, agentId: item.executing_agent_id },
      detail: {
        responsibleAccountId: item.responsible_account_id,
        executingAgentId: item.executing_agent_id,
      },
    });
  }
  return item;
}

/** Creates an item with the project's next key number, in the first status of its type's workflow. */
export async function createItem(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  input: CreateItemInput,
  opts: MoveOptions = {},
): Promise<Item> {
  return mutate(db, (tx) => createItemIn(tx, orgId, actor, input, opts));
}

/** Changes the item's own fields (not its status or assignment), at the caller's version. */
export async function updateItem(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  version: number,
  patch: ItemPatch,
): Promise<Item> {
  return mutate(db, (tx) => updateItemIn(tx, orgId, actor, itemId, version, patch));
}

/** {@link updateItem} inside the caller's transaction. */
export async function updateItemIn(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  version: number,
  patch: ItemPatch,
): Promise<Item> {
  const item = await loadItem(tx, orgId, itemId);
  await requireRole(tx, orgId, actor.accountId, item.project_id, "write");
  checkVersion(item, version);
  const set: Updateable<ItemsTable> = {};
  const changed: string[] = [];
  if (patch.title !== undefined && checkTitle(patch.title) !== item.title) {
    set.title = checkTitle(patch.title);
    changed.push("title");
  }
  if (patch.description !== undefined && patch.description !== item.description) {
    set.description = checkDescription(patch.description);
    changed.push("description");
  }
  if (patch.priority !== undefined && checkPriority(patch.priority) !== item.priority) {
    set.priority = patch.priority;
    changed.push("priority");
  }
  if (patch.dueDate !== undefined) {
    const due = checkDueDate(patch.dueDate);
    if (due !== dueDateOf(item)) {
      set.due_date = due;
      changed.push("dueDate");
    }
  }
  const labels = patch.labels === undefined ? undefined : checkLabels(patch.labels);
  if (labels !== undefined && labels.join("\n") !== item.labels.join("\n")) {
    set.labels = labels;
    changed.push("labels");
  }
  if (patch.parentId !== undefined && patch.parentId !== item.parent_id) {
    if (patch.parentId) await checkParent(tx, orgId, item.project_id, patch.parentId, item.id);
    set.parent_id = patch.parentId;
    changed.push("parent");
  }
  if (patch.fields !== undefined) {
    set.fields = checkFields({ ...item.fields, ...patch.fields });
    changed.push("fields");
  }
  if (changed.length === 0) return item;
  const after = await writeItem(tx, orgId, item, set);
  await addActivity(tx, orgId, item.id, actor, "updated", { changedFields: changed });
  const project = await loadProject(tx, orgId, item.project_id);
  const statuses = await statusesForType(tx, orgId, item.project_id, item.type);
  await stageEvent(tx, orgId, "item.updated", after, {
    actor,
    projectKey: project.key,
    statusCategory: categoryOf(statuses, after.status_key),
    changedFields: changed,
  });
  return after;
}
