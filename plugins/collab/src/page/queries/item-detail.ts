import { roleIn } from "../../domain/access.js";
import { dueDateOf } from "../../domain/due.js";
import { isWatching } from "../../domain/internal.js";
import type { CollabDb } from "../../store/db.js";
import type { Item, Project, Status } from "../../store/types.js";
import type {
  ArtifactRow,
  DecisionRow,
  ItemDetailResult,
  ItemLinkRow,
  ItemRef,
  NotFound,
  Priority,
} from "../contract.js";
import { Directory } from "../people.js";
import {
  decisionRows,
  header,
  isRunning,
  itemRef,
  itemTypeOf,
  progressBy,
  statusInfo,
  viewerItem,
  workflowsOf,
} from "./helpers.js";
import {
  Budget,
  fill,
  iso,
  isoOf,
  NOT_FOUND,
  type Params,
  type QueryCall,
  type QueryDeps,
  str,
} from "./shared.js";

/** Closed decisions an item page lists besides the open ones. */
const CLOSED_DECISIONS = 20;

/** How many conversations serve the item (null when the kernel read fails: the page still shows). */
async function conversationCount(
  deps: QueryDeps,
  orgId: string,
  itemId: string,
): Promise<number | null> {
  try {
    const list = await deps.ctx.conversations.bySubject({
      orgId,
      subject: { kind: "item", id: itemId },
    });
    return list.length;
  } catch (err) {
    deps.ctx.log.warn("collab could not count an item's conversations", { orgId, err });
    return null;
  }
}

/** Linked items of an item; cross-project links show only when the viewer sees that project too. */
async function loadItemLinks(
  db: CollabDb,
  orgId: string,
  accountId: string,
  project: Project,
  item: Item,
  statuses: Map<string, Status[]>,
): Promise<ItemLinkRow[]> {
  const linkRows = await db
    .selectFrom("item_links")
    .selectAll()
    .where("org_id", "=", orgId)
    .where((eb) => eb.or([eb("from_id", "=", item.id), eb("to_id", "=", item.id)]))
    .limit(200)
    .execute();
  const otherIds = linkRows.map((l) => (l.from_id === item.id ? l.to_id : l.from_id));
  const others = otherIds.length
    ? await db
        .selectFrom("items")
        .select(["id", "number", "title", "type", "status_key", "project_id"])
        .where("org_id", "=", orgId)
        .where("id", "in", otherIds)
        .execute()
    : [];
  const projectKeys = new Map<string, string>([[project.id, project.key]]);
  // Projects the viewer is not a member of are remembered too (one membership read each).
  const hidden = new Set<string>();
  for (const o of others) {
    if (projectKeys.has(o.project_id) || hidden.has(o.project_id)) continue;
    const role2 = await roleIn(db, orgId, accountId, o.project_id);
    if (!role2) {
      hidden.add(o.project_id);
      continue;
    }
    const pr = await db
      .selectFrom("projects")
      .select("key")
      .where("org_id", "=", orgId)
      .where("id", "=", o.project_id)
      .executeTakeFirst();
    if (pr) projectKeys.set(o.project_id, pr.key);
  }
  const workflowsByProject = new Map([[project.id, statuses]]);
  const links: ItemLinkRow[] = [];
  for (const l of linkRows) {
    const otherId = l.from_id === item.id ? l.to_id : l.from_id;
    const other = others.find((o) => o.id === otherId);
    const key = other ? projectKeys.get(other.project_id) : undefined;
    if (!other || !key) continue;
    let theirs = workflowsByProject.get(other.project_id);
    if (!theirs) {
      theirs = (await workflowsOf(db, orgId, other.project_id)).statuses;
      workflowsByProject.set(other.project_id, theirs);
    }
    links.push({
      kind: l.kind,
      direction: l.from_id === item.id ? "out" : "in",
      item: itemRef(other, key, theirs),
    });
  }
  return links;
}

/** Tab counts for an item detail page. */
async function loadItemCounts(
  deps: QueryDeps,
  orgId: string,
  itemId: string,
): Promise<ItemDetailResult["counts"]> {
  const counted = await deps.db
    .selectNoFrom((eb) => [
      eb
        .selectFrom("activity")
        .select((e) => e.fn.countAll<string>().as("n"))
        .where("org_id", "=", orgId)
        .where("item_id", "=", itemId)
        .as("activity"),
      eb
        .selectFrom("artifacts")
        .select((e) => e.fn.countAll<string>().as("n"))
        .where("org_id", "=", orgId)
        .where("item_id", "=", itemId)
        .as("artifacts"),
      eb
        .selectFrom("decisions")
        .select((e) => e.fn.countAll<string>().as("n"))
        .where("org_id", "=", orgId)
        .where("item_id", "=", itemId)
        .as("decisions"),
    ])
    .executeTakeFirstOrThrow();
  return {
    activity: Number(counted.activity ?? 0),
    artifacts: Number(counted.artifacts ?? 0),
    decisions: Number(counted.decisions ?? 0),
    conversations: await conversationCount(deps, orgId, itemId),
  };
}

export async function itemDetail(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ItemDetailResult | NotFound> {
  const { db } = deps;
  const found = await viewerItem(db, call.orgId, call.accountId, str(p, "key"));
  if (!found) return NOT_FOUND;
  const { item, project, role } = found;
  const { types, statuses } = await workflowsOf(db, call.orgId, project.id);
  const related = db
    .selectFrom("items")
    .select(["id", "number", "title", "type", "status_key", "project_id"])
    .where("org_id", "=", call.orgId);
  const parent = item.parent_id
    ? await related.where("id", "=", item.parent_id).executeTakeFirst()
    : undefined;
  const children = await related
    .where("parent_id", "=", item.id)
    .orderBy("number")
    .limit(200)
    .execute();
  const links = await loadItemLinks(db, call.orgId, call.accountId, project, item, statuses);
  const artifactRows = await db
    .selectFrom("artifacts")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("item_id", "=", item.id)
    .orderBy("created_at", "desc")
    .limit(200)
    .execute();
  const open = await db
    .selectFrom("decisions")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("item_id", "=", item.id)
    .where("state", "=", "open")
    .orderBy("created_at", "desc")
    .execute();
  const closed = await db
    .selectFrom("decisions")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("item_id", "=", item.id)
    .where("state", "!=", "open")
    .orderBy("created_at", "desc")
    .limit(CLOSED_DECISIONS)
    .execute();
  const childProgress = (await progressBy(db, call.orgId, "parent_id", [item.id])).get(item.id) ?? {
    done: 0,
    total: 0,
  };
  const counts = await loadItemCounts(deps, call.orgId, item.id);
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([
    project.owner_account_id,
    item.requester_account_id,
    item.responsible_account_id,
    ...artifactRows.map((a) => a.author.accountId),
  ]);
  const artifacts: ArtifactRow[] = [];
  for (const a of artifactRows) {
    artifacts.push({
      id: a.id,
      kind: a.kind,
      name: a.name,
      version: a.version,
      url: a.url,
      author: await dir.actor(a.author),
      createdAt: isoOf(a.created_at),
    });
  }
  const head = {
    project: header(project, role, dir),
    item: {
      id: item.id,
      key: `${project.key}-${item.number}`,
      type: item.type,
      title: item.title,
      description: item.description,
      statusKey: item.status_key,
      priority: item.priority as Priority,
      dueDate: dueDateOf(item),
      labels: item.labels,
      version: item.version,
      requester: dir.person(item.requester_account_id),
      responsible: dir.personOrNull(item.responsible_account_id),
      agent: await dir.agent(item.responsible_account_id, item.executing_agent_id),
      agentState: item.agent_state,
      agentStateAt: iso(item.agent_state_at),
      running: isRunning(item),
      agentConversationId: item.agent_conversation_id,
      closedAt: iso(item.closed_at),
      createdAt: isoOf(item.created_at),
      updatedAt: isoOf(item.updated_at),
    },
    type: itemTypeOf(types, item.type),
    statuses: (statuses.get(item.type) ?? []).map(statusInfo),
    parent: parent ? itemRef(parent, project.key, statuses) : null,
    childProgress,
    counts,
    canEdit: role !== "guest" && !project.archived,
    watching: await isWatching(db, call.orgId, item.id, call.accountId),
  };
  // Open decisions first: they are what the page acts on.
  const allDecisions = await decisionRows(
    db,
    call.orgId,
    call.accountId,
    project,
    item,
    [...open, ...closed],
    dir,
  );
  const budget = new Budget();
  budget.take(head);
  const decisions: DecisionRow[] = [];
  const kept = {
    children: [] as ItemRef[],
    links: [] as ItemLinkRow[],
    artifacts: [] as ArtifactRow[],
  };
  let truncated = fill(budget, allDecisions, decisions);
  truncated =
    fill(
      budget,
      children.map((c) => itemRef(c, project.key, statuses)),
      kept.children,
    ) || truncated;
  truncated = fill(budget, links, kept.links) || truncated;
  truncated = fill(budget, artifacts, kept.artifacts) || truncated;
  return { ...head, ...kept, decisions, truncated };
}
