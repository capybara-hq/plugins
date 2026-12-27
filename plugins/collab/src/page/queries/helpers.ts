import { type Expression, type ExpressionBuilder, type SqlBool, sql } from "kysely";
import { roleIn } from "../../domain/access.js";
import { currentAddressee } from "../../domain/decision-state.js";
import { DEFAULT_TYPES } from "../../domain/seed.js";
import type { DefaultAssignmentRule, GateRule } from "../../domain/workflow.js";
import type { CollabDb } from "../../store/db.js";
import type {
  CollabDatabase,
  Decision,
  Item,
  ItemType,
  Project,
  ProjectRole,
  Status,
} from "../../store/types.js";
import type {
  DecisionRow,
  ItemFilter,
  ItemRef,
  ItemTypeInfo,
  Progress,
  ProjectHeader,
  StatusInfo,
} from "../contract.js";
import type { Directory } from "../people.js";
import { ITEM_KEY, iso, isoOf, PROJECT_KEY } from "./shared.js";

/** The project with the viewer's role, or null when it is missing or hidden from them. */
export async function viewerProject(
  db: CollabDb,
  orgId: string,
  accountId: string,
  key: string,
): Promise<{ project: Project; role: ProjectRole } | null> {
  if (!PROJECT_KEY.test(key)) return null;
  const project = await db
    .selectFrom("projects")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("key", "=", key)
    .executeTakeFirst();
  if (!project) return null;
  const role = await roleIn(db, orgId, accountId, project.id);
  return role ? { project, role } : null;
}

/** The item `<KEY>-<n>` with its project and the viewer's role, or null when missing or hidden. */
export async function viewerItem(
  db: CollabDb,
  orgId: string,
  accountId: string,
  key: string,
): Promise<{ item: Item; project: Project; role: ProjectRole } | null> {
  const m = ITEM_KEY.exec(key);
  if (!m?.[1] || !m[2]) return null;
  const found = await viewerProject(db, orgId, accountId, m[1]);
  if (!found) return null;
  const item = await db
    .selectFrom("items")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("project_id", "=", found.project.id)
    .where("number", "=", Number(m[2]))
    .executeTakeFirst();
  return item ? { item, ...found } : null;
}

/** The project's item types (creation order) and each type's statuses in board order. */
export async function workflowsOf(
  db: CollabDb,
  orgId: string,
  projectId: string,
): Promise<{ types: ItemTypeInfo[]; statuses: Map<string, Status[]> }> {
  const typeRows = await db
    .selectFrom("item_types")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("project_id", "=", projectId)
    .orderBy("created_at")
    .orderBy("key")
    .execute();
  const rows = await db
    .selectFrom("statuses as s")
    .innerJoin("item_types as t", (j) =>
      j.onRef("t.workflow_id", "=", "s.workflow_id").onRef("t.org_id", "=", "s.org_id"),
    )
    .selectAll("s")
    .select("t.key as type_key")
    .where("s.org_id", "=", orgId)
    .where("t.project_id", "=", projectId)
    .orderBy("s.position")
    .execute();
  const statuses = new Map<string, Status[]>();
  for (const { type_key, ...status } of rows) {
    const list = statuses.get(type_key) ?? [];
    list.push(status);
    statuses.set(type_key, list);
  }
  return { types: sortTypes(typeRows).map(typeInfo), statuses };
}

type TypeRow = Pick<ItemType, "key" | "name_zh" | "name_en" | "icon" | "created_at">;

/**
 * Item types in type order: seeded types keep their seed order (one transaction: equal
 * created_at), the rest by key.
 */
export function sortTypes<T extends TypeRow>(rows: T[]): T[] {
  const seedOrder = (key: string) => {
    const i = DEFAULT_TYPES.findIndex((t) => t.key === key);
    return i === -1 ? DEFAULT_TYPES.length : i;
  };
  return [...rows].sort(
    (a, b) =>
      a.created_at.getTime() - b.created_at.getTime() ||
      seedOrder(a.key) - seedOrder(b.key) ||
      a.key.localeCompare(b.key),
  );
}

export function typeInfo(t: TypeRow): ItemTypeInfo {
  return { key: t.key, name: { zh: t.name_zh, en: t.name_en }, icon: t.icon };
}

export function itemTypeOf(types: ItemTypeInfo[], key: string): ItemTypeInfo {
  return (
    types.find((t) => t.key === key) ?? {
      key,
      name: { zh: key, en: key },
      icon: null,
    }
  );
}

/**
 * Done / total per group of items (`project_id` or `parent_id`), in one aggregate: an item's
 * category is its status's in its type's workflow (canceled ones leave the total).
 */
export async function progressBy(
  db: CollabDb,
  orgId: string,
  by: "project_id" | "parent_id",
  ids: string[],
): Promise<Map<string, Progress>> {
  const out = new Map<string, Progress>();
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom("items as i")
    .leftJoin("item_types as t", (j) =>
      j
        .onRef("t.org_id", "=", "i.org_id")
        .onRef("t.project_id", "=", "i.project_id")
        .onRef("t.key", "=", "i.type"),
    )
    .leftJoin("statuses as s", (j) =>
      j
        .onRef("s.org_id", "=", "i.org_id")
        .onRef("s.workflow_id", "=", "t.workflow_id")
        .onRef("s.key", "=", "i.status_key"),
    )
    .select(`i.${by} as group_id`)
    .select([
      sql<string>`count(*) FILTER (WHERE s.category IS DISTINCT FROM 'canceled')`.as("total"),
      sql<string>`count(*) FILTER (WHERE s.category = 'done')`.as("done"),
    ])
    .where("i.org_id", "=", orgId)
    .where(`i.${by}`, "in", ids)
    .groupBy(`i.${by}`)
    .execute();
  for (const r of rows) {
    if (r.group_id) out.set(r.group_id, { done: Number(r.done), total: Number(r.total) });
  }
  return out;
}

/** The SQL test "this open decision waits on the viewer" (its addressee or one of its recipients). */
export function waitsOn(viewer: string) {
  return sql<SqlBool>`(d.addressee_account_id = ${viewer} OR ${viewer} = ANY(d.addressees))`;
}

/** Whether an item's executing agent has a run going (the recorded run state, see `AgentState`). */
export function isRunning(item: Pick<Item, "executing_agent_id" | "agent_state">): boolean {
  return item.executing_agent_id !== null && item.agent_state === "working";
}

export function statusInfo(s: Status): StatusInfo {
  return {
    key: s.key,
    name: { zh: s.name_zh, en: s.name_en },
    category: s.category,
    next: s.next_keys ?? [],
    gate: (s.gate as GateRule | null) ?? null,
    defaultAssignment: (s.default_assignment as DefaultAssignmentRule | null) ?? null,
  };
}

export function statusOf(statuses: Map<string, Status[]>, type: string, key: string): StatusInfo {
  const s = statuses.get(type)?.find((x) => x.key === key);
  return s
    ? statusInfo(s)
    : {
        key,
        name: { zh: key, en: key },
        category: "todo",
        next: [],
        gate: null,
        defaultAssignment: null,
      };
}

export function header(project: Project, role: ProjectRole, dir: Directory): ProjectHeader {
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    description: project.description,
    archived: project.archived,
    role,
    owner: dir.person(project.owner_account_id),
  };
}

export function itemRef(
  item: Pick<Item, "id" | "number" | "title" | "type" | "status_key">,
  projectKey: string,
  statuses: Map<string, Status[]>,
): ItemRef {
  const s = statusOf(statuses, item.type, item.status_key);
  return {
    id: item.id,
    key: `${projectKey}-${item.number}`,
    title: item.title,
    statusKey: s.key,
    statusName: s.name,
    statusCategory: s.category,
  };
}

type ItemsEb = ExpressionBuilder<CollabDatabase, "items">;

/** The filter as SQL conditions on `items` (the viewer resolves "me"). */
export function filterConds(eb: ItemsEb, f: ItemFilter, viewer: string): Expression<SqlBool>[] {
  const conds: Expression<SqlBool>[] = [];
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const num = /^(?:[A-Z][A-Z0-9]{1,9}-)?([1-9][0-9]{0,8})$/i.exec(f.q.trim())?.[1];
    conds.push(
      eb.or([
        eb("items.title", "ilike", like),
        ...(num ? [eb("items.number", "=", Number(num))] : []),
      ]),
    );
  }
  if (f.responsible) {
    conds.push(
      eb("items.responsible_account_id", "=", f.responsible === "me" ? viewer : f.responsible),
    );
  }
  if (f.agent) conds.push(eb("items.executing_agent_id", "=", f.agent));
  if (f.label) conds.push(sql<SqlBool>`${f.label} = ANY(items.labels)`);
  if (f.priority !== undefined) conds.push(eb("items.priority", "=", f.priority));
  return conds;
}

export interface OpenDecisionStats {
  count: number;
  gate: string | null;
  /** One of them waits on the viewer. */
  mine: boolean;
}

/**
 * Open decisions per item, the target of an open gate request and whether one waits on the
 * viewer, for a set of items.
 */
export async function openDecisionStats(
  db: CollabDb,
  orgId: string,
  viewer: string,
  itemIds: string[],
): Promise<Map<string, OpenDecisionStats>> {
  const stats = new Map<string, OpenDecisionStats>();
  if (itemIds.length === 0) return stats;
  const rows = await db
    .selectFrom("decisions as d")
    .select(["d.item_id", "d.kind", "d.gate_target"])
    .select(waitsOn(viewer).as("mine"))
    .where("d.org_id", "=", orgId)
    .where("d.state", "=", "open")
    .where("d.item_id", "in", itemIds)
    .execute();
  for (const r of rows) {
    const s = stats.get(r.item_id) ?? { count: 0, gate: null, mine: false };
    s.count += 1;
    if (r.kind === "gate" && r.gate_target) s.gate = r.gate_target;
    if (r.mine) s.mine = true;
    stats.set(r.item_id, s);
  }
  return stats;
}

/** Decisions as the pages show them; `canAnswer` from the addressing rules of today. */
export async function decisionRows(
  db: CollabDb,
  orgId: string,
  viewer: string,
  project: Project,
  item: Item,
  decisions: Decision[],
  dir: Directory,
): Promise<DecisionRow[]> {
  const out: DecisionRow[] = [];
  const addressing = new Map<string, { addressee: string; answerers: string[] }>();
  for (const d of decisions) {
    if (d.state === "open") {
      addressing.set(d.id, await currentAddressee(db, orgId, project, item, d));
    }
  }
  await dir.load(
    decisions.flatMap((d) => [
      d.asker.accountId,
      addressing.get(d.id)?.addressee ?? d.addressee_account_id,
      (d.answer as { accountId?: string } | null)?.accountId,
    ]),
  );
  for (const d of decisions) {
    const now = addressing.get(d.id);
    const answer = d.answer as { optionId?: string; text?: string; accountId?: string } | null;
    out.push({
      id: d.id,
      kind: d.kind,
      question: d.question,
      options: (d.options as { id: string; label: string }[]).map((o) => ({
        id: o.id,
        label: o.label,
      })),
      recommendation: (d.recommendation as { optionId: string; why: string } | null) ?? null,
      blocking: d.blocking,
      state: d.state,
      asker: await dir.actor(d.asker),
      addressee: dir.person(now?.addressee ?? d.addressee_account_id),
      answer: answer
        ? {
            optionId: answer.optionId ?? null,
            text: answer.text ?? null,
            by: dir.personOrNull(answer.accountId),
          }
        : null,
      gateTarget: d.gate_target,
      deadlineAt: iso(d.deadline_at),
      createdAt: isoOf(d.created_at),
      answeredAt: iso(d.answered_at),
      canAnswer: Boolean(now?.answerers.includes(viewer)),
    });
  }
  return out;
}
