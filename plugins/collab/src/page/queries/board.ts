import { sql } from "kysely";
import { dueDateOf } from "../../domain/due.js";
import {
  BOARD_MAX_CARDS,
  type BoardCard,
  type BoardColumn,
  type CategoryColumnKey,
  ITEMS_MAX_PAGE_SIZE,
  type ItemRow,
  type ItemSortField,
  type LocalText,
  type NotFound,
  type Priority,
  type ProjectBoardResult,
  type ProjectItemsResult,
  type StatusCategory,
  type StatusInfo,
} from "../contract.js";
import { Directory } from "../people.js";
import {
  filterConds,
  header,
  isRunning,
  openDecisionStats,
  statusInfo,
  statusOf,
  viewerProject,
  workflowsOf,
} from "./helpers.js";
import {
  Budget,
  fill,
  filterOf,
  isoOf,
  NOT_FOUND,
  optInt,
  optStr,
  type Params,
  type QueryCall,
  type QueryDeps,
  str,
} from "./shared.js";

/** Columns of the all-types category board, in display and drop-priority order. */
// capybara:allow-module-state read-only constant
const CATEGORY_COLUMNS: readonly {
  key: CategoryColumnKey;
  name: LocalText;
  categories: readonly [StatusCategory, ...StatusCategory[]];
}[] = [
  { key: "open", name: { zh: "待处理", en: "Open" }, categories: ["backlog", "todo"] },
  { key: "in_progress", name: { zh: "进行中", en: "In progress" }, categories: ["in_progress"] },
  { key: "review", name: { zh: "评审中", en: "Review" }, categories: ["review"] },
  { key: "closed", name: { zh: "已结束", en: "Closed" }, categories: ["done", "canceled"] },
];

export async function projectBoard(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ProjectBoardResult | NotFound> {
  const { db } = deps;
  const found = await viewerProject(db, call.orgId, call.accountId, str(p, "project"));
  if (!found) return NOT_FOUND;
  const { project, role } = found;
  const { types, statuses } = await workflowsOf(db, call.orgId, project.id);
  const requested = optStr(p, "type");
  const type = requested !== undefined && requested !== "" ? requested : null;
  let columns: BoardColumn[];
  if (type !== null) {
    const typeStatuses = statuses.get(type);
    if (!typeStatuses) return NOT_FOUND;
    columns = typeStatuses.map((s) => ({ ...statusInfo(s), locked: s.gate !== null }));
  } else {
    columns = CATEGORY_COLUMNS.map((c) => ({
      key: c.key,
      name: c.name,
      category: c.categories[0],
      categories: [...c.categories],
      next: [],
      gate: null,
      defaultAssignment: null,
      locked: false,
    }));
  }
  const workflows: Record<string, StatusInfo[]> = {};
  for (const t of types) {
    workflows[t.key] = (statuses.get(t.key) ?? []).map(statusInfo);
  }
  const filter = filterOf(p);
  let itemsQuery = db
    .selectFrom("items")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("project_id", "=", project.id);
  if (type !== null) itemsQuery = itemsQuery.where("type", "=", type);
  const rows = await itemsQuery
    .where((eb) => eb.and(filterConds(eb, filter, call.accountId)))
    // Open items first, then the newest closed ones.
    .orderBy(sql`closed_at IS NULL`, "desc")
    .orderBy("updated_at", "desc")
    .orderBy("number", "desc")
    .limit(BOARD_MAX_CARDS + 1)
    .execute();
  const truncated = rows.length > BOARD_MAX_CARDS;
  const items = rows.slice(0, BOARD_MAX_CARDS);
  const parentIds = [...new Set(items.map((i) => i.parent_id).filter((x): x is string => !!x))];
  const parents = parentIds.length
    ? await db
        .selectFrom("items")
        .select(["id", "number"])
        .where("org_id", "=", call.orgId)
        .where("id", "in", parentIds)
        .execute()
    : [];
  const parentKey = new Map(parents.map((x) => [x.id, `${project.key}-${x.number}`]));
  const stats = await openDecisionStats(
    db,
    call.orgId,
    call.accountId,
    items.map((i) => i.id),
  );
  // The type scope's counts: the same filter, every type.
  const perType = await db
    .selectFrom("items")
    .select(["type", (eb) => eb.fn.countAll<string>().as("n")])
    .where("org_id", "=", call.orgId)
    .where("project_id", "=", project.id)
    .where((eb) => eb.and(filterConds(eb, filter, call.accountId)))
    .groupBy("type")
    .execute();
  const typeCounts: Record<string, number> = Object.fromEntries(types.map((t) => [t.key, 0]));
  for (const r of perType) typeCounts[r.type] = Number(r.n);
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([project.owner_account_id, ...items.map((i) => i.responsible_account_id)]);
  await dir.prefetchAgents(items.map((i) => i.responsible_account_id));
  const all: BoardCard[] = [];
  for (const i of items) {
    const st = statusOf(statuses, i.type, i.status_key);
    all.push({
      id: i.id,
      key: `${project.key}-${i.number}`,
      type: i.type,
      title: i.title,
      statusKey: i.status_key,
      statusName: st.name,
      statusCategory: st.category,
      priority: i.priority as Priority,
      dueDate: dueDateOf(i),
      labels: i.labels,
      version: i.version,
      responsible: dir.personOrNull(i.responsible_account_id),
      agent: await dir.agent(i.responsible_account_id, i.executing_agent_id),
      agentState: i.agent_state,
      running: isRunning(i),
      parentKey: i.parent_id ? (parentKey.get(i.parent_id) ?? null) : null,
      openDecisions: stats.get(i.id)?.count ?? 0,
      pendingGate: stats.get(i.id)?.gate ?? null,
      awaitingMe: stats.get(i.id)?.mine ?? false,
      updatedAt: isoOf(i.updated_at),
    });
  }
  const head = {
    project: header(project, role, dir),
    types,
    type,
    columns,
    workflows,
    typeCounts,
  };
  const budget = new Budget();
  budget.take(head);
  const cards: BoardCard[] = [];
  const cut = fill(budget, all, cards);
  return {
    ...head,
    cards,
    truncated: truncated || cut,
    canEdit: role !== "guest" && !project.archived,
  };
}

const SORT_COLUMNS: Record<ItemSortField, string> = {
  key: "number",
  title: "title",
  status: "status_key",
  priority: "priority",
  due: "due_date",
  updated: "updated_at",
  created: "created_at",
};

export async function projectItems(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ProjectItemsResult | NotFound> {
  const { db } = deps;
  const found = await viewerProject(db, call.orgId, call.accountId, str(p, "project"));
  if (!found) return NOT_FOUND;
  const { project, role } = found;
  const page = Math.max(1, optInt(p, "page") ?? 1);
  const pageSize = Math.min(ITEMS_MAX_PAGE_SIZE, Math.max(1, optInt(p, "pageSize") ?? 50));
  const rawSort = p.sort as { field?: unknown; dir?: unknown } | undefined;
  const field: ItemSortField =
    rawSort && typeof rawSort.field === "string" && rawSort.field in SORT_COLUMNS
      ? (rawSort.field as ItemSortField)
      : "updated";
  const dirSort = rawSort?.dir === "asc" ? "asc" : "desc";
  const filter = filterOf(p);
  const base = db
    .selectFrom("items")
    .where("org_id", "=", call.orgId)
    .where("project_id", "=", project.id)
    .where((eb) => {
      const conds = filterConds(eb, filter, call.accountId);
      if (filter.type) conds.push(eb("items.type", "=", filter.type));
      if (filter.status) conds.push(eb("items.status_key", "=", filter.status));
      if (filter.open === true) conds.push(eb("items.closed_at", "is", null));
      if (filter.open === false) conds.push(eb("items.closed_at", "is not", null));
      return eb.and(conds);
    });
  const total = await base
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .executeTakeFirstOrThrow();
  const ordered =
    field === "due"
      ? base
          .selectAll()
          .orderBy("due_date", (ob) =>
            dirSort === "asc" ? ob.asc().nullsLast() : ob.desc().nullsLast(),
          )
      : base.selectAll().orderBy(sql.ref(SORT_COLUMNS[field]), dirSort);
  const rows = await ordered
    .orderBy("number", "desc")
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .execute();
  const { types, statuses } = await workflowsOf(db, call.orgId, project.id);
  const stats = await openDecisionStats(
    db,
    call.orgId,
    call.accountId,
    rows.map((i) => i.id),
  );
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([project.owner_account_id, ...rows.map((i) => i.responsible_account_id)]);
  await dir.prefetchAgents(rows.map((i) => i.responsible_account_id));
  const all: ItemRow[] = [];
  for (const i of rows) {
    const s = statusOf(statuses, i.type, i.status_key);
    all.push({
      id: i.id,
      key: `${project.key}-${i.number}`,
      type: i.type,
      title: i.title,
      statusKey: s.key,
      statusName: s.name,
      statusCategory: s.category,
      priority: i.priority as Priority,
      dueDate: dueDateOf(i),
      labels: i.labels,
      version: i.version,
      responsible: dir.personOrNull(i.responsible_account_id),
      agent: await dir.agent(i.responsible_account_id, i.executing_agent_id),
      agentState: i.agent_state,
      running: isRunning(i),
      awaitingMe: stats.get(i.id)?.mine ?? false,
      updatedAt: isoOf(i.updated_at),
      createdAt: isoOf(i.created_at),
    });
  }
  const head = {
    project: header(project, role, dir),
    types,
    total: Number(total.n),
    page,
    pageSize,
    canEdit: role !== "guest" && !project.archived,
  };
  const budget = new Budget();
  budget.take(head);
  const out: ItemRow[] = [];
  const truncated = fill(budget, all, out);
  return { ...head, rows: out, truncated };
}
