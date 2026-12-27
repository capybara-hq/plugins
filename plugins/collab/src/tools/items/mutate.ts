import type { InputRequired, ToolCallContext, ToolResult, ToolSpec } from "@capybara-hq/plugin-sdk";
import { decisionEffects } from "../../decisions-queue.js";
import { assign } from "../../domain/assignment.js";
import { CollabError } from "../../domain/errors.js";
import { loadItem } from "../../domain/internal.js";
import {
  type CreateItemInput,
  createItem,
  type ItemPatch,
  type MoveOptions,
  transition,
  updateItem,
} from "../../domain/items.js";
import { statusesForType } from "../../domain/workflow.js";
import type { Item, Project } from "../../store/types.js";
import {
  agentAllowedFor,
  assertStillAssigned,
  droppedAgentNote,
  guarded,
  int,
  itemByKey,
  namesOf,
  optStr,
  personOf,
  projectByKey,
  str,
  type ToolDeps,
  writing,
} from "../common.js";
import { keyOf, personLabel, result, statusLabel } from "../format.js";
import {
  droppedNote,
  resolveConfirmedTarget,
  reviewDefaultAssignments,
  type Target,
  targetPhrase,
} from "./assignment.js";
import { AGENT_PROP, KEY_PROP, RESPONSIBLE_PROP, VERSION_PROP } from "./schema.js";

const ITEM_CREATE: ToolSpec = {
  name: "item_create",
  title: "Create item",
  description:
    "Create a tracker item (requirement, task or bug) in a project, optionally as a child of " +
    "another item and assigned to a person and their agent.\n" +
    "It starts in the first status of its type's workflow; without a responsible person the " +
    "status's default assignment applies (e.g. new bugs go to the engineering member). Assigning " +
    "someone other than your person asks your person to confirm first. Use item_search first to " +
    "avoid duplicates.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: 'The project key, e.g. "CAP".' },
      type: {
        type: "string",
        description: 'The item type: "requirement", "task" or "bug" (or a type the project added).',
      },
      title: { type: "string", maxLength: 200, description: "A short title." },
      description: {
        type: "string",
        maxLength: 50000,
        description: "Markdown description; attach long documents with artifact_attach.",
      },
      parent: { type: "string", description: 'The parent item key, e.g. "CAP-12".' },
      responsible: RESPONSIBLE_PROP,
      agent: AGENT_PROP,
      priority: {
        type: "integer",
        minimum: 0,
        maximum: 4,
        description: "0 none, 1 urgent, 2 high, 3 normal (default), 4 low.",
      },
      labels: {
        type: "array",
        items: { type: "string", maxLength: 50 },
        maxItems: 20,
        description: "Labels.",
      },
      dueDate: {
        type: "string",
        description: 'Optional due date as YYYY-MM-DD, e.g. "2026-12-31".',
      },
    },
    required: ["project", "type", "title"],
    additionalProperties: false,
  },
  keyArgs: ["project", "type", "title"],
  defaultPolicy: "allow",
};

const ITEM_UPDATE: ToolSpec = {
  name: "item_update",
  title: "Update item",
  description:
    "Change a tracker item's own fields: title, description, priority, dueDate, labels, parent or custom " +
    "fields, at the version you last read.\n" +
    "Fields left out of patch stay. Use item_transition to change the status and item_assign to " +
    "change who works on it.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      version: VERSION_PROP,
      patch: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 200 },
          description: {
            type: "string",
            maxLength: 50000,
            description: "Replaces the whole description.",
          },
          priority: { type: "integer", minimum: 0, maximum: 4 },
          dueDate: {
            type: ["string", "null"],
            description: 'Due date as YYYY-MM-DD (e.g. "2026-12-31"), or null to clear.',
          },
          labels: {
            type: "array",
            items: { type: "string", maxLength: 50 },
            maxItems: 20,
            description: "Replaces all labels.",
          },
          parent: {
            type: ["string", "null"],
            description: "The new parent item key, or null to detach.",
          },
          fields: {
            type: "object",
            description: "Custom fields merged into the existing ones (under 16 KB of JSON).",
          },
        },
        additionalProperties: false,
      },
    },
    required: ["key", "version", "patch"],
    additionalProperties: false,
  },
  keyArgs: ["key"],
  defaultPolicy: "allow",
};

const ITEM_TRANSITION: ToolSpec = {
  name: "item_transition",
  title: "Move item",
  description:
    "Move a tracker item to another status of its workflow, at the version you last read.\n" +
    "item_get lists the allowed next statuses. Moving into a gated status does not move the item: " +
    "it asks the confirming person and reports who it waits on. A status's default assignment " +
    "that hands work to another person asks your person to confirm before moving.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      version: VERSION_PROP,
      to: { type: "string", description: 'The target status key, e.g. "in_progress".' },
    },
    required: ["key", "version", "to"],
    additionalProperties: false,
  },
  keyArgs: ["key", "to"],
  defaultPolicy: "allow",
};

const ITEM_ASSIGN: ToolSpec = {
  name: "item_assign",
  title: "Assign item",
  description:
    "Assign a tracker item to a responsible person and the agent that works on it for them, at " +
    "the version you last read.\n" +
    "Assigning your own person (with or without one of their agents) happens at once; assigning " +
    "anyone else always asks your person to confirm first, and the call waits for the answer. " +
    "The new agent receives the item as work it may accept.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      version: VERSION_PROP,
      responsible: RESPONSIBLE_PROP,
      agent: AGENT_PROP,
    },
    required: ["key", "version", "responsible"],
    additionalProperties: false,
  },
  keyArgs: ["key", "responsible"],
  defaultPolicy: "allow",
};

function buildCreateItemInput(
  projectId: string,
  type: string,
  title: string,
  input: Record<string, unknown>,
  parent: Item | undefined,
  target: Target | null,
): CreateItemInput {
  const created: CreateItemInput = { projectId, type, title };
  const description = optStr(input, "description");
  if (description) created.description = description;
  if (parent) created.parentId = parent.id;
  if (target) {
    created.responsibleAccountId = target.accountId;
    if (target.agentId) created.executingAgentId = target.agentId;
  }
  if (typeof input.priority === "number") created.priority = input.priority;
  if (typeof input.dueDate === "string") created.dueDate = input.dueDate;
  if (Array.isArray(input.labels)) created.labels = input.labels as string[];
  return created;
}

async function handleItemCreate(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult | InputRequired> {
  const { db } = deps;
  const person = personOf(call);
  const project = await projectByKey(db, call.orgId, person, str(input, "project"));
  const type = str(input, "type");
  const title = str(input, "title");
  const parentKey = optStr(input, "parent");
  const parent = parentKey ? (await itemByKey(db, call.orgId, person, parentKey)).item : undefined;

  let target: Target | null = null;
  const responsible = optStr(input, "responsible");
  if (responsible) {
    const resolved = await resolveConfirmedTarget(
      deps,
      call,
      project,
      person,
      () => responsible,
      input.agent,
      (phrase) => `Create ${type} "${title}" in ${project.key} assigned to ${phrase}?`,
      `Not created: the user declined creating "${title}" assigned to someone else. Ask the user who should take it, or create it without a responsible person.`,
    );
    if ("response" in resolved) return resolved.response;
    target = resolved.target;
  } else if (input.agent !== undefined && input.agent !== null) {
    throw new CollabError(
      "invalid_assignee",
      "An agent needs a responsible person. Pass responsible too.",
    );
  }

  const createInput = buildCreateItemInput(project.id, type, title, input, parent, target);
  const write = (checkDefaultAssignment?: MoveOptions["checkDefaultAssignment"]) =>
    writing(deps, call, (actor) =>
      createItem(db, call.orgId, actor, createInput, {
        agentAllowed: agentAllowedFor(deps, call.orgId),
        ...(checkDefaultAssignment && { checkDefaultAssignment }),
      }),
    );
  const out = responsible
    ? { value: await write() }
    : await reviewDefaultAssignments(
        deps,
        call,
        (phrase, pending) =>
          `Create ${type} "${title}" in ${project.key}, with ${pending.statusName}'s default assignment to ${phrase}?`,
        `Not created: the user did not approve the default assignment for "${title}". Ask who should take it.`,
        write,
      );
  if ("response" in out) return out.response;
  const item = out.value;
  const key = keyOf(project.key, item);
  const names = await namesOf(deps, call.orgId, [item.responsible_account_id]);
  const who = item.responsible_account_id
    ? ` Responsible: ${personLabel(names, item.responsible_account_id)}; agent: ${item.executing_agent_id ?? "none"}.`
    : " Unassigned.";
  const dropped = target ? droppedNote(target) : await droppedAgentNote(deps, call.orgId, item.id);
  return result(
    `Created ${key} [${item.type}] "${item.title}" in status ${item.status_key} (version ${item.version}).${who}${dropped}`,
    { zh: `创建了 ${key}`, en: `Created ${key}` },
  );
}

async function parseUpdatePatch(
  deps: ToolDeps,
  orgId: string,
  person: string,
  raw: Record<string, unknown>,
): Promise<ItemPatch> {
  const patch: ItemPatch = {};
  if (typeof raw.title === "string") patch.title = raw.title;
  if (typeof raw.description === "string") patch.description = raw.description;
  if (typeof raw.priority === "number") patch.priority = raw.priority;
  if (raw.dueDate === null || typeof raw.dueDate === "string") patch.dueDate = raw.dueDate;
  if (Array.isArray(raw.labels)) patch.labels = raw.labels as string[];
  if (raw.fields && typeof raw.fields === "object") {
    patch.fields = raw.fields as Record<string, unknown>;
  }
  if (raw.parent === null) patch.parentId = null;
  else if (typeof raw.parent === "string") {
    patch.parentId = (await itemByKey(deps.db, orgId, person, raw.parent)).item.id;
  }
  return patch;
}

async function handleItemUpdate(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  await assertStillAssigned(deps, call, item);
  const raw = (input.patch ?? {}) as Record<string, unknown>;
  const patch = await parseUpdatePatch(deps, call.orgId, person, raw);
  const after = await writing(deps, call, (actor) =>
    updateItem(db, call.orgId, actor, item.id, int(input, "version"), patch),
  );
  const key = keyOf(project.key, after);
  const unchanged = after.version === item.version ? " Nothing changed." : "";
  return result(`Updated ${key} (version ${after.version}).${unchanged}`, {
    zh: `更新了 ${key}`,
    en: `Updated ${key}`,
  });
}

async function formatTransitionResult(
  deps: ToolDeps,
  call: ToolCallContext,
  person: string,
  project: Project,
  item: Item,
  to: string,
  out: Awaited<ReturnType<typeof transition>>,
): Promise<ToolResult> {
  const { db } = deps;
  const key = keyOf(project.key, item);
  const statuses = await statusesForType(db, call.orgId, project.id, item.type);
  if ("gate" in out) {
    const now = await loadItem(db, call.orgId, item.id);
    const names = await namesOf(deps, call.orgId, [out.gate.addressee_account_id]);
    const who = names.get(out.gate.addressee_account_id) ?? out.gate.addressee_account_id;
    return result(
      `Gate requested: moving ${key} to ${statusLabel(statuses, to)} needs confirmation, waiting on ${who} (decision ${out.gate.id}). The item stays in ${statusLabel(statuses, now.status_key)} (version ${now.version}). Do not ask again; continue with work that does not depend on the move.`,
      { zh: `${key} 等待 ${who} 确认`, en: `${key} waits on ${who}` },
    );
  }
  const after = out.item;
  let tail = "";
  if (
    after.responsible_account_id !== item.responsible_account_id ||
    after.executing_agent_id !== item.executing_agent_id
  ) {
    const names = await namesOf(deps, call.orgId, [after.responsible_account_id]);
    tail = ` It was handed to ${personLabel(names, after.responsible_account_id)} with agent ${after.executing_agent_id ?? "none"}.`;
    if (after.responsible_account_id !== person || after.executing_agent_id !== call.agentId) {
      tail += " You are no longer assigned to it: stop working on it.";
    }
  }
  if (after.status_key !== to) {
    tail += ` It then moved on to ${statusLabel(statuses, after.status_key)}.`;
  }
  tail += await droppedAgentNote(deps, call.orgId, item.id);
  return result(`${key} moved to ${statusLabel(statuses, to)} (version ${after.version}).${tail}`, {
    zh: `${key} 移至 ${to}`,
    en: `${key} moved to ${to}`,
  });
}

async function handleItemTransition(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult | InputRequired> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  await assertStillAssigned(deps, call, item);
  const to = str(input, "to");
  const key = keyOf(project.key, item);
  const reviewed = await reviewDefaultAssignments(
    deps,
    call,
    (phrase, pending) =>
      `Move ${key}? The ${pending.statusName} status will assign ${pending.item ? keyOf(project.key, pending.item) : key} to ${phrase}.`,
    `Not moved: the user did not approve the default assignment for ${key}. Ask who should take the work.`,
    (checkDefaultAssignment) =>
      writing(deps, call, (actor) =>
        transition(db, call.orgId, actor, item.id, int(input, "version"), to, {
          agentAllowed: agentAllowedFor(deps, call.orgId),
          decisions: decisionEffects,
          checkDefaultAssignment,
        }),
      ),
  );
  if ("response" in reviewed) return reviewed.response;
  return formatTransitionResult(deps, call, person, project, item, to, reviewed.value);
}

async function handleItemAssign(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult | InputRequired> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  await assertStillAssigned(deps, call, item);
  const key = keyOf(project.key, item);
  const version = int(input, "version");
  const resolved = await resolveConfirmedTarget(
    deps,
    call,
    project,
    person,
    () => str(input, "responsible"),
    input.agent,
    (phrase) => `Assign ${key} to ${phrase}?`,
    `Not assigned: the user declined assigning ${key} to someone else. Ask the user who should take it.`,
  );
  if ("response" in resolved) return resolved.response;
  const chosen = resolved.target;
  const after = await writing(deps, call, (actor) =>
    assign(
      db,
      call.orgId,
      actor,
      item.id,
      version,
      { responsibleAccountId: chosen.accountId, executingAgentId: chosen.agentId },
      decisionEffects,
    ),
  );
  const phrase = await targetPhrase(deps, call.orgId, chosen);
  const same = after.version === item.version ? " It already was." : "";
  return result(
    `Assigned ${key} to ${phrase} (version ${after.version}).${same}${droppedNote(chosen)}`,
    { zh: `${key} 已指派`, en: `Assigned ${key}` },
  );
}

/** Registers the item mutation tools (`item_create`, `item_update`, `item_transition`, `item_assign`). */
export function registerItemMutateTools(deps: ToolDeps): void {
  const { ctx } = deps;
  ctx.tools.register(
    ITEM_CREATE,
    guarded((input, call) => handleItemCreate(deps, input, call)),
  );
  ctx.tools.register(
    ITEM_UPDATE,
    guarded((input, call) => handleItemUpdate(deps, input, call)),
  );
  ctx.tools.register(
    ITEM_TRANSITION,
    guarded((input, call) => handleItemTransition(deps, input, call)),
  );
  ctx.tools.register(
    ITEM_ASSIGN,
    guarded((input, call) => handleItemAssign(deps, input, call)),
  );
}
