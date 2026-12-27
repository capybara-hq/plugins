import type { UiActionResult, UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import { requireRole } from "../../domain/access.js";
import { assign, assignIn } from "../../domain/assignment.js";
import { answerersOf } from "../../domain/decisions.js";
import { comment, createItem, transition, updateItemIn } from "../../domain/items.js";
import { setItemWatching } from "../../domain/watchers.js";
import { mutate } from "../../store/db.js";
import { agentAllowedFor } from "../../tools/common.js";
import { type ActionDeps, ActionPayloadError, payloadFields } from "../../ui/actions.js";
import {
  AGENT_REFUSED,
  agentUsable,
  ID_MAX,
  ITEM_INPUT,
  ITEMS,
  namesFor,
  nullableString,
  objectOf,
  optBool,
  optLabels,
  optPriority,
  optString,
  optUuid,
  refusing,
  reqString,
  requireItemWrite,
  reqVersion,
  statusName,
  text,
  writing,
} from "./shared.js";

function parseItemCreatePayload(payload: unknown) {
  const p = objectOf(payload);
  const { projectId } = payloadFields(p, { projectId: "uuid" });
  const type = reqString(p, "type", 64);
  const title = reqString(p, "title", 1000);
  const description = optString(p, "description", 60_000);
  const parentId = optUuid(p, "parentId");
  const responsible = optString(p, "responsibleAccountId", ID_MAX);
  const agentId = optString(p, "agentId", ID_MAX);
  const priority = optPriority(p);
  const dueDate = nullableString(p, "dueDate", 32);
  const labels = optLabels(p);

  const input: Parameters<typeof createItem>[3] = { projectId, type, title };
  if (description !== undefined) input.description = description;
  if (parentId) input.parentId = parentId;
  if (responsible) input.responsibleAccountId = responsible;
  if (agentId) input.executingAgentId = agentId;
  if (priority !== undefined) input.priority = priority;
  if (dueDate !== undefined) input.dueDate = dueDate;
  if (labels) input.labels = labels;

  return { projectId, responsible, agentId, input };
}

/** `item.create`: the agent must be one the responsible person may use. */
export async function itemCreate(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const { projectId, responsible, agentId, input } = parseItemCreatePayload(args.payload);
  return refusing(
    async () => {
      await requireRole(deps.db, args.orgId, args.accountId, projectId, "write");
      if (agentId && !responsible) {
        return {
          toast: text(
            "选择智能体前请先选择负责人。",
            "Pick the responsible person before an agent.",
          ),
        };
      }
      if (responsible && agentId && !(await agentUsable(deps, args.orgId, responsible, agentId))) {
        return { toast: AGENT_REFUSED };
      }
      await writing(deps, args.orgId, (hooks) =>
        createItem(deps.db, args.orgId, { accountId: args.accountId }, input, {
          agentAllowed: agentAllowedFor(deps, args.orgId),
          decisions: hooks,
        }),
      );
      return { invalidate: [...ITEMS] };
    },
    { invalid_input: ITEM_INPUT },
  );
}

function parseItemUpdatePayload(payload: unknown) {
  const p = objectOf(payload);
  const { itemId } = payloadFields(p, { itemId: "uuid" });
  const version = reqVersion(p);
  const title = optString(p, "title", 1000);
  const description = optString(p, "description", 60_000);
  const priority = optPriority(p);
  const dueDate = nullableString(p, "dueDate", 32);
  const labels = optLabels(p);
  const parentId = p.parentId === null ? null : optUuid(p, "parentId");
  const responsible = optString(p, "responsibleAccountId", ID_MAX);
  const agentId = p.agentId === null ? null : optString(p, "agentId", ID_MAX);
  if (agentId !== undefined && responsible === undefined) {
    throw new ActionPayloadError("agentId needs responsibleAccountId");
  }

  const patch: Parameters<typeof updateItemIn>[5] = {};
  if (title !== undefined) patch.title = title;
  if (description !== undefined) patch.description = description;
  if (priority !== undefined) patch.priority = priority;
  if (dueDate !== undefined) patch.dueDate = dueDate;
  if (labels !== undefined) patch.labels = labels;
  if (parentId !== undefined) patch.parentId = parentId;

  return { itemId, version, responsible, agentId, patch };
}

/**
 * `item.update`: the item's own fields at the version the person saw, then (with
 * `responsibleAccountId`) the assignment at the version the update returned.
 */
export async function itemUpdate(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const { itemId, version, responsible, agentId, patch } = parseItemUpdatePayload(args.payload);
  return refusing(
    async () => {
      await requireItemWrite(deps, args.orgId, args.accountId, itemId);
      if (responsible && agentId && !(await agentUsable(deps, args.orgId, responsible, agentId))) {
        return { toast: AGENT_REFUSED, invalidate: [...ITEMS] };
      }
      // One transaction: a refused assignment leaves the fields unsaved too.
      await writing(deps, args.orgId, (hooks) =>
        mutate(deps.db, async (tx) => {
          const actor = { accountId: args.accountId };
          const updated = await updateItemIn(tx, args.orgId, actor, itemId, version, patch);
          if (responsible === undefined) return updated;
          // The assignment follows at whatever version the update left (no client arithmetic).
          return assignIn(
            tx,
            args.orgId,
            actor,
            itemId,
            updated.version,
            { responsibleAccountId: responsible, executingAgentId: agentId ?? null },
            hooks,
          );
        }),
      );
      return { invalidate: [...ITEMS] };
    },
    { invalid_input: ITEM_INPUT },
  );
}

/**
 * `item.move`: a drop on another column. Into a gated column the confirmer's drop moves the
 * item; anyone else's asks the confirmer (a gate decision) and the item stays.
 */
export async function itemMove(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { itemId } = payloadFields(p, { itemId: "uuid" });
  const version = reqVersion(p);
  const to = reqString(p, "to", 64);
  return refusing(async () => {
    const out = await writing(deps, args.orgId, (hooks) =>
      transition(deps.db, args.orgId, { accountId: args.accountId }, itemId, version, to, {
        agentAllowed: agentAllowedFor(deps, args.orgId),
        decisions: hooks,
        requestGate: true,
      }),
    );
    if ("item" in out) return { invalidate: [...ITEMS] };
    const name = await statusName(deps, args.orgId, itemId, to);
    const item = await deps.db
      .selectFrom("items")
      .selectAll()
      .where("org_id", "=", args.orgId)
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    const confirmers = await answerersOf(deps.db, args.orgId, out.gate, item);
    const names = await namesFor(deps, args.orgId, confirmers);
    return {
      toast: text(
        `移到「${name.zh}」需要确认，已请 ${names.zh} 确认。`,
        `Moving to "${name.en}" needs confirmation; asked ${names.en}.`,
      ),
      invalidate: [...ITEMS],
    };
  });
}

/** `item.assign`: the clicking person is the consent; the agent must be usable by the person. */
export async function itemAssign(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { itemId, responsibleAccountId } = payloadFields(p, {
    itemId: "uuid",
    responsibleAccountId: "id",
  });
  const version = reqVersion(p);
  const agentId = p.agentId === null ? null : reqString(p, "agentId", ID_MAX);
  return refusing(async () => {
    await requireItemWrite(deps, args.orgId, args.accountId, itemId);
    if (agentId && !(await agentUsable(deps, args.orgId, responsibleAccountId, agentId))) {
      return { toast: AGENT_REFUSED };
    }
    await writing(deps, args.orgId, (hooks) =>
      assign(
        deps.db,
        args.orgId,
        { accountId: args.accountId },
        itemId,
        version,
        { responsibleAccountId, executingAgentId: agentId },
        hooks,
      ),
    );
    return { invalidate: [...ITEMS] };
  });
}

/** Changes the viewer's own subscription. */
export async function itemWatch(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { itemId } = payloadFields(p, { itemId: "uuid" });
  const watching = optBool(p, "watching");
  if (watching === undefined) throw new ActionPayloadError("watching is missing");
  return refusing(
    async () => {
      await setItemWatching(deps.db, args.orgId, { accountId: args.accountId }, itemId, watching);
      return { invalidate: ["item.detail"] };
    },
    {},
    ["item.detail"],
  );
}

/** `item.comment`. */
export async function itemComment(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { itemId } = payloadFields(p, { itemId: "uuid" });
  const body = reqString(p, "body", 20_000);
  return refusing(
    async () => {
      await writing(deps, args.orgId, () =>
        comment(deps.db, args.orgId, { accountId: args.accountId }, itemId, body),
      );
      return { invalidate: ["item.activity", "item.detail"] };
    },
    {
      invalid_input: text(
        "评论不能为空，最多 20000 字。",
        "A comment must not be empty and at most 20000 characters.",
      ),
    },
  );
}
