import { type SqlBool, sql } from "kysely";
import { roleIn } from "../../domain/access.js";
import { dueDateOf } from "../../domain/due.js";
import type { Item, Status } from "../../store/types.js";
import type {
  AgentItemsResult,
  AgentsUsableResult,
  DecisionRow,
  ItemByConversationResult,
  NotFound,
  PeopleSearchResult,
  Priority,
} from "../contract.js";
import { Directory } from "../people.js";
import { decisionRows, itemTypeOf, statusOf, viewerProject, workflowsOf } from "./helpers.js";
import {
  Budget,
  fill,
  isoOf,
  NOT_FOUND,
  optInt,
  optStr,
  type Params,
  type QueryCall,
  type QueryDeps,
  str,
} from "./shared.js";

/** Open items an agent section lists. */
const AGENT_ITEMS_MAX = 100;
/** Candidate items checked when resolving a conversation's item. */
const CONVERSATION_CANDIDATES = 5;

export async function peopleSearch(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<PeopleSearchResult | NotFound> {
  const query = (optStr(p, "query") ?? "").slice(0, 100);
  const limit = Math.min(50, Math.max(1, optInt(p, "limit") ?? 20));
  const projectKey = optStr(p, "project");
  if (projectKey === undefined) {
    // Adding someone to a project: org members, for anyone who owns a project or may create one.
    if (call.role === "guest") return NOT_FOUND;
    const people = await deps.ctx.people.search({ orgId: call.orgId, query, limit });
    return {
      people: people.map((x) => ({ id: x.id, name: x.name ?? x.id, avatar: x.avatar ?? null })),
    };
  }
  const found = await viewerProject(deps.db, call.orgId, call.accountId, projectKey);
  if (!found) return NOT_FOUND;
  const members = await deps.db
    .selectFrom("project_members")
    .select("account_id")
    .where("org_id", "=", call.orgId)
    .where("project_id", "=", found.project.id)
    .where("role", "!=", "guest")
    .execute();
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load(members.map((m) => m.account_id));
  const needle = query.toLowerCase();
  const people = members
    .map((m) => dir.person(m.account_id))
    .filter((x) => x.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, limit);
  return { people };
}

export async function agentsUsable(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<AgentsUsableResult | NotFound> {
  const found = await viewerProject(deps.db, call.orgId, call.accountId, str(p, "project"));
  if (!found) return NOT_FOUND;
  const accountId = str(p, "accountId");
  // Only for someone who may be responsible here, and only to a viewer who may assign.
  const target = await roleIn(deps.db, call.orgId, accountId, found.project.id);
  if (found.role === "guest" || !target || target === "guest") return { agents: [] };
  const dir = new Directory(deps.ctx, call.orgId);
  return { agents: [...(await dir.usable(accountId)).values()] };
}

/**
 * The collab item a conversation serves: candidates are items whose agent last worked in it
 * (run state) or whose history has an agent write from it; the kernel's subject index
 * (`ctx.conversations.bySubject`, own subjects only) confirms one.
 */
async function itemOfConversation(
  deps: QueryDeps,
  orgId: string,
  conversationId: string,
): Promise<Item | null> {
  const { db } = deps;
  const direct = await db
    .selectFrom("items")
    .select("id")
    .where("org_id", "=", orgId)
    .where("agent_conversation_id", "=", conversationId)
    .orderBy("updated_at", "desc")
    .limit(CONVERSATION_CANDIDATES)
    .execute();
  const viaActivity = await db
    .selectFrom("activity")
    .select("item_id")
    .distinct()
    .where("org_id", "=", orgId)
    // Matches the partial index activity_conversation (predicate and expression).
    .where(sql<SqlBool>`actor ? 'conversationId' AND actor->>'conversationId' = ${conversationId}`)
    .limit(CONVERSATION_CANDIDATES)
    .execute();
  const ids = [...new Set([...direct.map((r) => r.id), ...viaActivity.map((r) => r.item_id)])];
  for (const id of ids.slice(0, CONVERSATION_CANDIDATES * 2)) {
    const serving = await deps.ctx.conversations.bySubject({
      orgId,
      subject: { kind: "item", id },
    });
    if (serving.some((c) => c.id === conversationId)) {
      return (
        (await db
          .selectFrom("items")
          .selectAll()
          .where("org_id", "=", orgId)
          .where("id", "=", id)
          .executeTakeFirst()) ?? null
      );
    }
  }
  return null;
}

export async function itemByConversation(
  deps: QueryDeps,
  call: QueryCall,
): Promise<ItemByConversationResult> {
  if (!call.conversationId) return { item: null };
  const { db } = deps;
  const item = await itemOfConversation(deps, call.orgId, call.conversationId);
  if (!item) return { item: null };
  const role = await roleIn(db, call.orgId, call.accountId, item.project_id);
  if (!role) return { item: null };
  const project = await db
    .selectFrom("projects")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("id", "=", item.project_id)
    .executeTakeFirstOrThrow();
  const { types, statuses } = await workflowsOf(db, call.orgId, project.id);
  const open = await db
    .selectFrom("decisions")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("item_id", "=", item.id)
    .where("state", "=", "open")
    .orderBy("created_at", "desc")
    .execute();
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([item.responsible_account_id]);
  const s = statusOf(statuses, item.type, item.status_key);
  const decisions = await decisionRows(db, call.orgId, call.accountId, project, item, open, dir);
  const budget = new Budget();
  const openDecisions: DecisionRow[] = [];
  const truncated = fill(budget, decisions, openDecisions);
  return {
    truncated,
    item: {
      id: item.id,
      key: `${project.key}-${item.number}`,
      title: item.title,
      projectKey: project.key,
      projectName: project.name,
      type: itemTypeOf(types, item.type),
      statusKey: s.key,
      statusName: s.name,
      statusCategory: s.category,
      priority: item.priority as Priority,
      dueDate: dueDateOf(item),
      labels: item.labels,
      version: item.version,
      responsible: dir.personOrNull(item.responsible_account_id),
      agent: await dir.agent(item.responsible_account_id, item.executing_agent_id),
      agentState: item.agent_state,
      openDecisions,
      canEdit: role !== "guest" && !project.archived,
    },
  };
}

export async function agentItems(deps: QueryDeps, call: QueryCall): Promise<AgentItemsResult> {
  if (!call.agentId) return { items: [] };
  const rows = await deps.db
    .selectFrom("items as i")
    .innerJoin("projects as p", (j) =>
      j.onRef("p.id", "=", "i.project_id").onRef("p.org_id", "=", "i.org_id"),
    )
    .innerJoin("project_members as m", (j) =>
      j.onRef("m.project_id", "=", "i.project_id").onRef("m.org_id", "=", "i.org_id"),
    )
    .selectAll("i")
    .select("p.key as project_key")
    .where("i.org_id", "=", call.orgId)
    .where("i.executing_agent_id", "=", call.agentId)
    .where("i.closed_at", "is", null)
    .where("m.account_id", "=", call.accountId)
    .orderBy("i.updated_at", "desc")
    .limit(AGENT_ITEMS_MAX)
    .execute();
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load(rows.map((r) => r.responsible_account_id));
  const statusCache = new Map<string, Map<string, Status[]>>();
  const items = [];
  for (const r of rows) {
    let statuses = statusCache.get(r.project_id);
    if (!statuses) {
      statuses = (await workflowsOf(deps.db, call.orgId, r.project_id)).statuses;
      statusCache.set(r.project_id, statuses);
    }
    const s = statusOf(statuses, r.type, r.status_key);
    items.push({
      id: r.id,
      key: `${r.project_key}-${r.number}`,
      title: r.title,
      projectKey: r.project_key,
      statusKey: s.key,
      statusName: s.name,
      statusCategory: s.category,
      responsible: dir.personOrNull(r.responsible_account_id),
      agentState: r.agent_state,
      updatedAt: isoOf(r.updated_at),
    });
  }
  const kept: AgentItemsResult["items"] = [];
  const truncated = fill(new Budget(), items, kept);
  return { items: kept, truncated };
}
