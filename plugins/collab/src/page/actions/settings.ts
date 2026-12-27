import type { UiActionResult, UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import { isArchived, requireRole } from "../../domain/access.js";
import { type DecisionHooks, readdressOpen } from "../../domain/decision-state.js";
import { cancelOpenDecisionsOfProject } from "../../domain/decisions.js";
import { CollabError } from "../../domain/errors.js";
import type { DefaultAssignmentRule, GateRule } from "../../domain/workflow.js";
import { type CollabDb, mutate } from "../../store/db.js";
import { type ActionDeps, ActionPayloadError, payloadFields } from "../../ui/actions.js";
import {
  ID_MAX,
  objectOf,
  optBool,
  optString,
  PROJECT_QUERIES,
  refusingProject,
  reqString,
  type Toast,
  text,
  writing,
} from "./shared.js";

// capybara:allow-module-state read-only constant
const GATE_RULES: ReadonlySet<string> = new Set([
  "requester",
  "responsible",
  "owner",
  "member",
  "function",
]);

const KERNEL_UNAVAILABLE = text(
  "暂时无法核对成员或智能体，请稍后再试。",
  "Members or agents could not be checked right now. Try again shortly.",
);

const MEMBER_REFUSED = text(
  "确认人或默认负责人必须是项目的所有者或成员。",
  "A confirmer or default assignee must be an owner or member of the project.",
);

const DEFAULT_AGENT_REFUSED = text(
  "默认负责人不能使用这个智能体，请选择他可用的智能体。",
  "The default assignee cannot use this agent. Pick one of the agents they may use.",
);

interface StatusPatchInput {
  type: string;
  key: string;
  gate?: GateRule | null;
  defaultAssignment?: DefaultAssignmentRule | null;
}

interface ParsedSettings {
  projectId: string;
  name: string | undefined;
  description: string | undefined;
  archived: boolean | undefined;
  statuses: StatusPatchInput[];
}

function gateRuleOf(v: unknown): GateRule | null {
  if (v === null) return null;
  const o = objectOf(v);
  const confirmer = o.confirmer;
  if (typeof confirmer !== "string" || !GATE_RULES.has(confirmer)) {
    throw new ActionPayloadError("gate.confirmer is not valid");
  }
  if (confirmer === "member") return { confirmer, accountId: reqString(o, "accountId", ID_MAX) };
  if (confirmer === "function") {
    const label = reqString(o, "functionLabel", 50).trim();
    if (!label) throw new ActionPayloadError("gate.functionLabel is empty");
    return { confirmer, functionLabel: label };
  }
  return { confirmer } as GateRule;
}

function assignmentRuleOf(v: unknown): DefaultAssignmentRule | null {
  if (v === null) return null;
  const o = objectOf(v);
  const accountId = optString(o, "accountId", ID_MAX);
  const functionLabel = optString(o, "functionLabel", 50)?.trim();
  const agentId = optString(o, "agentId", ID_MAX);
  const memberAgent = optBool(o, "memberAgent");
  if (!accountId && !functionLabel) {
    throw new ActionPayloadError("defaultAssignment needs accountId or functionLabel");
  }
  return {
    ...(accountId ? { accountId } : { functionLabel: functionLabel as string }),
    ...(agentId ? { agentId } : {}),
    ...(memberAgent ? { memberAgent } : {}),
  };
}

function parseStatusPatch(raw: unknown): StatusPatchInput {
  const s = objectOf(raw);
  const out: StatusPatchInput = {
    type: reqString(s, "type", 64),
    key: reqString(s, "key", 64),
  };
  if ("gate" in s) out.gate = gateRuleOf(s.gate);
  if ("defaultAssignment" in s) out.defaultAssignment = assignmentRuleOf(s.defaultAssignment);
  return out;
}

function parseSettingsPayload(payload: unknown): ParsedSettings {
  const p = objectOf(payload);
  const { projectId } = payloadFields(p, { projectId: "uuid" });
  const name = optString(p, "name", 200)?.trim();
  const description = optString(p, "description", 10_000);
  const archived = optBool(p, "archived");
  const rawStatuses = p.statuses;
  if (rawStatuses !== undefined && (!Array.isArray(rawStatuses) || rawStatuses.length > 200)) {
    throw new ActionPayloadError("statuses must be a list");
  }
  const statuses = ((rawStatuses as unknown[] | undefined) ?? []).map(parseStatusPatch);
  return { projectId, name, description, archived, statuses };
}

/** The project's active (non-guest) members, by account id, with their function labels. */
async function activeMembers(deps: ActionDeps, orgId: string, projectId: string) {
  const rows = await deps.db
    .selectFrom("project_members")
    .select(["account_id", "function_label"])
    .where("org_id", "=", orgId)
    .where("project_id", "=", projectId)
    .where("role", "!=", "guest")
    .execute();
  return new Map(rows.map((r) => [r.account_id, r.function_label]));
}

/** A rule's JSON with sorted keys (jsonb reorders keys, the action builds them its own way). */
function ruleKey(rule: unknown): string {
  if (rule === null || rule === undefined) return "null";
  const o = rule as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k]]),
  );
}
const sameRule = (a: unknown, b: unknown) => ruleKey(a) === ruleKey(b);

async function changedRules(
  deps: ActionDeps,
  orgId: string,
  projectId: string,
  statuses: StatusPatchInput[],
): Promise<{ gates: GateRule[]; rules: DefaultAssignmentRule[] }> {
  const stored = await deps.db
    .selectFrom("statuses as s")
    .innerJoin("item_types as t", (j) =>
      j.onRef("t.workflow_id", "=", "s.workflow_id").onRef("t.org_id", "=", "s.org_id"),
    )
    .select(["t.key as type", "s.key", "s.gate", "s.default_assignment"])
    .where("s.org_id", "=", orgId)
    .where("t.project_id", "=", projectId)
    .execute();
  const before = new Map(stored.map((r) => [`${r.type}/${r.key}`, r]));
  const gates: GateRule[] = [];
  const rules: DefaultAssignmentRule[] = [];
  for (const s of statuses) {
    const old = before.get(`${s.type}/${s.key}`);
    if (s.gate && !sameRule(s.gate, old?.gate)) gates.push(s.gate);
    if (s.defaultAssignment && !sameRule(s.defaultAssignment, old?.default_assignment)) {
      rules.push(s.defaultAssignment);
    }
  }
  return { gates, rules };
}

async function checkNamedMembers(
  deps: ActionDeps,
  orgId: string,
  members: Map<string, string | null>,
  gates: GateRule[],
  rules: DefaultAssignmentRule[],
): Promise<Toast | null> {
  const named = [
    ...gates.flatMap((g) => (g.confirmer === "member" ? [g.accountId] : [])),
    ...rules.flatMap((r) => (r.accountId ? [r.accountId] : [])),
  ];
  if (named.some((id) => !members.has(id))) return MEMBER_REFUSED;
  if (named.length === 0) return null;
  let people: { id: string; active?: boolean }[];
  try {
    people = await deps.ctx.people.get({ orgId, accountIds: [...new Set(named)] });
  } catch (err) {
    deps.ctx.log.warn("collab could not read people for project settings", { orgId, err });
    return KERNEL_UNAVAILABLE;
  }
  const active = new Set(people.filter((p) => p.active !== false).map((p) => p.id));
  return named.some((id) => !active.has(id)) ? MEMBER_REFUSED : null;
}

async function checkAgentUsableByAll(
  deps: ActionDeps,
  orgId: string,
  accountIds: string[],
  agentId: string,
): Promise<Toast | null> {
  for (const id of accountIds) {
    let usable: { id: string }[];
    try {
      usable = await deps.ctx.agents.usableBy({ orgId, accountId: id });
    } catch (err) {
      deps.ctx.log.warn("collab could not read usable agents for project settings", {
        orgId,
        err,
      });
      return KERNEL_UNAVAILABLE;
    }
    if (!usable.some((a) => a.id === agentId)) return DEFAULT_AGENT_REFUSED;
  }
  return null;
}

async function checkRuleAgents(
  deps: ActionDeps,
  orgId: string,
  members: Map<string, string | null>,
  rules: DefaultAssignmentRule[],
): Promise<Toast | null> {
  for (const rule of rules) {
    if (!rule.agentId) continue;
    const who = rule.accountId
      ? [rule.accountId]
      : [...members].filter(([, label]) => label === rule.functionLabel).map(([id]) => id);
    const refusal = await checkAgentUsableByAll(deps, orgId, who, rule.agentId);
    if (refusal) return refusal;
  }
  return null;
}

/**
 * Why a gate or default assignment that changed names a target that cannot work, or null: a
 * named person must be an active non-guest member; an agent must be one the named member (or
 * every member with the label) may use. Unchanged rules are not checked again; people are read
 * in one call; a failed kernel read refuses the save.
 */
async function invalidRuleTarget(
  deps: ActionDeps,
  orgId: string,
  projectId: string,
  statuses: StatusPatchInput[],
): Promise<Toast | null> {
  const { gates, rules } = await changedRules(deps, orgId, projectId, statuses);
  if (gates.length === 0 && rules.length === 0) return null;
  const members = await activeMembers(deps, orgId, projectId);
  const memberRefusal = await checkNamedMembers(deps, orgId, members, gates, rules);
  if (memberRefusal) return memberRefusal;
  return checkRuleAgents(deps, orgId, members, rules);
}

function projectUpdatePatch(parsed: ParsedSettings) {
  const patch: { name?: string; description?: string; archived?: boolean } = {};
  if (parsed.name !== undefined) patch.name = parsed.name;
  if (parsed.description !== undefined) patch.description = parsed.description;
  if (parsed.archived !== undefined) patch.archived = parsed.archived;
  return patch;
}

function statusUpdatePatch(s: StatusPatchInput) {
  const patch: { gate?: string | null; default_assignment?: string | null } = {};
  if ("gate" in s) patch.gate = s.gate === null ? null : JSON.stringify(s.gate);
  if ("defaultAssignment" in s) {
    patch.default_assignment =
      s.defaultAssignment === null ? null : JSON.stringify(s.defaultAssignment);
  }
  return patch;
}

async function applyStatusPatches(
  tx: CollabDb,
  orgId: string,
  projectId: string,
  statuses: StatusPatchInput[],
): Promise<boolean> {
  let gatesChanged = false;
  for (const s of statuses) {
    const type = await tx
      .selectFrom("item_types")
      .select("workflow_id")
      .where("org_id", "=", orgId)
      .where("project_id", "=", projectId)
      .where("key", "=", s.type)
      .executeTakeFirst();
    if (!type?.workflow_id) {
      throw new CollabError("invalid_input", `Unknown item type "${s.type}".`);
    }
    const patch = statusUpdatePatch(s);
    if (Object.keys(patch).length === 0) continue;
    const done = await tx
      .updateTable("statuses")
      .set(patch)
      .where("org_id", "=", orgId)
      .where("workflow_id", "=", type.workflow_id)
      .where("key", "=", s.key)
      .executeTakeFirst();
    if (Number(done.numUpdatedRows) === 0) {
      throw new CollabError("invalid_input", `Unknown status "${s.key}".`);
    }
    if ("gate" in s) gatesChanged = true;
  }
  return gatesChanged;
}

async function applySettingsInTx(
  tx: CollabDb,
  args: UiOrgActionArgs,
  parsed: ParsedSettings,
  unarchive: boolean,
  hooks: DecisionHooks,
): Promise<void> {
  await requireRole(tx, args.orgId, args.accountId, parsed.projectId, "owner", {
    allowArchived: unarchive,
  });
  const set = projectUpdatePatch(parsed);
  const wasArchived = await isArchived(tx, args.orgId, parsed.projectId);
  if (Object.keys(set).length > 0) {
    await tx
      .updateTable("projects")
      .set(set)
      .where("org_id", "=", args.orgId)
      .where("id", "=", parsed.projectId)
      .execute();
  }
  // Archiving makes the project read-only: its open decisions are canceled (inbox items
  // resolved, askers told), so no reminder or escalation fires afterwards.
  if (parsed.archived === true && !wasArchived) {
    await cancelOpenDecisionsOfProject(
      tx,
      args.orgId,
      { accountId: args.accountId },
      parsed.projectId,
      hooks,
    );
  }
  const gatesChanged = await applyStatusPatches(tx, args.orgId, parsed.projectId, parsed.statuses);
  // A changed gate rule changes who confirms the open requests into that status.
  if (gatesChanged) await readdressOpen(tx, args.orgId, { projectId: parsed.projectId }, hooks);
}

/** `settings.save` (project owners): name, description, archive flag, gates, handoffs. */
export async function settingsSave(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const parsed = parseSettingsPayload(args.payload);
  if (parsed.name !== undefined && !parsed.name) {
    return { toast: text("项目名称不能为空。", "The project name must not be empty.") };
  }
  // An archived project takes only the save that unarchives it (with any other changes).
  const unarchive = parsed.archived === false;
  return refusingProject(async () => {
    await requireRole(deps.db, args.orgId, args.accountId, parsed.projectId, "owner", {
      allowArchived: unarchive,
    });
    const invalidTarget = await invalidRuleTarget(
      deps,
      args.orgId,
      parsed.projectId,
      parsed.statuses,
    );
    if (invalidTarget) return { toast: invalidTarget, invalidate: [...PROJECT_QUERIES] };
    await writing(deps, args.orgId, (hooks) =>
      mutate(deps.db, (tx) => applySettingsInTx(tx, args, parsed, unarchive, hooks)),
    );
    return { invalidate: [...PROJECT_QUERIES] };
  });
}
