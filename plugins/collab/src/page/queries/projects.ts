import { sql } from "kysely";
import type { CollabDb } from "../../store/db.js";
import {
  type MemberFace,
  type MemberRow,
  type NotFound,
  PROJECT_FACES_PER_KIND,
  type ProjectSettingsResult,
  type ProjectsListResult,
  type TypeCount,
} from "../contract.js";
import { Directory } from "../people.js";
import {
  header,
  progressBy,
  sortTypes,
  statusInfo,
  viewerProject,
  waitsOn,
  workflowsOf,
} from "./helpers.js";
import {
  Budget,
  fill,
  isoOf,
  NOT_FOUND,
  type Params,
  type QueryCall,
  type QueryDeps,
  str,
} from "./shared.js";

/** A project's people and the agents working in it, as {@link projectFacts} reads them. */
interface ProjectMembers {
  /** Account ids in join order. */
  people: string[];
  /** [the person whose agent it is, agent id]: executing agents of open items, then default agents. */
  agents: [string | null, string][];
}

/** The member stack of a project row: who is named, and how many there are of each. */
function shownFaces(owner: string, m: ProjectMembers | undefined) {
  const people = [owner, ...(m?.people ?? []).filter((id) => id !== owner)];
  const seen = new Set<string>();
  const agents: [string | null, string][] = [];
  for (const pair of m?.agents ?? []) {
    if (seen.has(pair[1])) continue;
    seen.add(pair[1]);
    agents.push(pair);
  }
  return {
    people: people.slice(0, PROJECT_FACES_PER_KIND),
    agents: agents.slice(0, PROJECT_FACES_PER_KIND),
    peopleCount: people.length,
    agentCount: agents.length,
  };
}

/**
 * What the projects list shows of each project beyond its own row, each fact one aggregate over
 * all the projects (no query per project).
 */
async function projectFacts(db: CollabDb, orgId: string, viewer: string, ids: string[]) {
  const progress = await progressBy(db, orgId, "project_id", ids);
  const openByType = new Map<string, TypeCount[]>();
  const openItems = new Map<string, number>();
  const overdueItems = new Map<string, number>();
  const awaitingMe = new Map<string, number>();
  const latest = new Map<string, Date>();
  const members = new Map<string, ProjectMembers>();
  const facts = { progress, openByType, openItems, overdueItems, awaitingMe, latest, members };
  if (ids.length === 0) return facts;
  const typeRows = await db
    .selectFrom("item_types")
    .select(["project_id", "key", "name_zh", "name_en", "icon", "created_at"])
    .where("org_id", "=", orgId)
    .where("project_id", "in", ids)
    .execute();
  const openRows = await db
    .selectFrom("items")
    .select(["project_id", "type", (eb) => eb.fn.countAll<string>().as("n")])
    .where("org_id", "=", orgId)
    .where("project_id", "in", ids)
    .where("closed_at", "is", null)
    .groupBy(["project_id", "type"])
    .execute();
  const open = new Map(openRows.map((r) => [`${r.project_id}/${r.type}`, Number(r.n)]));
  for (const r of openRows) {
    openItems.set(r.project_id, (openItems.get(r.project_id) ?? 0) + Number(r.n));
  }
  const overdueRows = await db
    .selectFrom("items")
    .select(["project_id", (eb) => eb.fn.countAll<string>().as("n")])
    .where("org_id", "=", orgId)
    .where("project_id", "in", ids)
    .where("closed_at", "is", null)
    .where("due_date", "is not", null)
    .where(sql<boolean>`due_date < CURRENT_DATE`)
    .groupBy("project_id")
    .execute();
  for (const r of overdueRows) overdueItems.set(r.project_id, Number(r.n));
  for (const t of sortTypes(typeRows)) {
    const list = openByType.get(t.project_id) ?? [];
    list.push({
      type: t.key,
      name: { zh: t.name_zh, en: t.name_en },
      count: open.get(`${t.project_id}/${t.key}`) ?? 0,
    });
    openByType.set(t.project_id, list);
  }
  const waiting = await db
    .selectFrom("decisions as d")
    .innerJoin("items as i", (j) =>
      j.onRef("i.id", "=", "d.item_id").onRef("i.org_id", "=", "d.org_id"),
    )
    .select(["i.project_id", (eb) => eb.fn.countAll<string>().as("n")])
    .where("d.org_id", "=", orgId)
    .where("d.state", "=", "open")
    .where(waitsOn(viewer))
    .where("i.project_id", "in", ids)
    .groupBy("i.project_id")
    .execute();
  for (const r of waiting) awaitingMe.set(r.project_id, Number(r.n));
  // The newest item change or history entry (each item's newest entry is one index lookup).
  const changed = await db
    .selectFrom("items as i")
    .select((eb) => {
      const newestEntry = eb
        .selectFrom("activity as a")
        .select((e) => e.fn.max("a.created_at").as("at"))
        .whereRef("a.item_id", "=", "i.id")
        .whereRef("a.org_id", "=", "i.org_id");
      return ["i.project_id", sql<Date>`max(greatest(i.updated_at, (${newestEntry})))`.as("at")];
    })
    .where("i.org_id", "=", orgId)
    .where("i.project_id", "in", ids)
    .groupBy("i.project_id")
    .execute();
  for (const r of changed) if (r.at) latest.set(r.project_id, new Date(r.at));
  const memberRows = await db
    .selectFrom("project_members")
    .select(["project_id", "account_id", "default_agent_id"])
    .where("org_id", "=", orgId)
    .where("project_id", "in", ids)
    .orderBy("project_id")
    .orderBy("created_at")
    .orderBy("account_id")
    .execute();
  const executing = await db
    .selectFrom("items")
    .select(["project_id", "responsible_account_id", "executing_agent_id"])
    .select((eb) => eb.fn.max("updated_at").as("at"))
    .where("org_id", "=", orgId)
    .where("project_id", "in", ids)
    .where("closed_at", "is", null)
    .where("executing_agent_id", "is not", null)
    .groupBy(["project_id", "responsible_account_id", "executing_agent_id"])
    .orderBy("at", "desc")
    .execute();
  const entry = (id: string) => {
    let m = members.get(id);
    if (!m) {
      m = { people: [], agents: [] };
      members.set(id, m);
    }
    return m;
  };
  for (const r of executing) {
    if (r.executing_agent_id) {
      entry(r.project_id).agents.push([r.responsible_account_id, r.executing_agent_id]);
    }
  }
  for (const r of memberRows) {
    const m = entry(r.project_id);
    m.people.push(r.account_id);
    if (r.default_agent_id) m.agents.push([r.account_id, r.default_agent_id]);
  }
  return facts;
}

export async function projectsList(deps: QueryDeps, call: QueryCall): Promise<ProjectsListResult> {
  const { db } = deps;
  const rows = await db
    .selectFrom("projects as p")
    .innerJoin("project_members as m", (j) =>
      j.onRef("m.project_id", "=", "p.id").onRef("m.org_id", "=", "p.org_id"),
    )
    .selectAll("p")
    .select("m.role")
    .where("p.org_id", "=", call.orgId)
    .where("m.account_id", "=", call.accountId)
    .orderBy("p.archived")
    .orderBy("p.name")
    .execute();
  const ids = rows.map((r) => r.id);
  const facts = await projectFacts(db, call.orgId, call.accountId, ids);
  const dir = new Directory(deps.ctx, call.orgId);
  // Only the faces shown are named: one people read, one usable-agents read per person.
  const faces = new Map(
    rows.map((r) => [r.id, shownFaces(r.owner_account_id, facts.members.get(r.id))]),
  );
  await dir.load([
    ...rows.map((r) => r.owner_account_id),
    ...[...faces.values()].flatMap((f) => f.people),
  ]);
  const agentOwners = [...faces.values()].flatMap((f) => f.agents.map(([acc]) => acc));
  await dir.prefetchAgents(agentOwners);
  const all: ProjectsListResult["projects"] = [];
  for (const r of rows) {
    const shown = faces.get(r.id) ?? { people: [], agents: [], peopleCount: 0, agentCount: 0 };
    const members: MemberFace[] = shown.people.map((id) => ({ kind: "person", ...dir.person(id) }));
    for (const [acc, agentId] of shown.agents) {
      const a = await dir.agent(acc, agentId);
      if (a) members.push({ kind: "agent", ...a });
    }
    const latest = facts.latest.get(r.id);
    all.push({
      id: r.id,
      key: r.key,
      name: r.name,
      description: r.description,
      archived: r.archived,
      role: r.role,
      owner: dir.person(r.owner_account_id),
      openItems: facts.openItems.get(r.id) ?? 0,
      overdueItems: facts.overdueItems.get(r.id) ?? 0,
      progress: facts.progress.get(r.id) ?? { done: 0, total: 0 },
      openByType: facts.openByType.get(r.id) ?? [],
      awaitingMe: facts.awaitingMe.get(r.id) ?? 0,
      members,
      memberCount: { people: shown.peopleCount, agents: shown.agentCount },
      updatedAt: isoOf(latest && latest > r.created_at ? latest : r.created_at),
    });
  }
  const projects: ProjectsListResult["projects"] = [];
  const truncated = fill(new Budget(), all, projects);
  return { projects, canCreate: call.role !== "guest", truncated };
}

export async function projectSettings(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ProjectSettingsResult | NotFound> {
  const { db } = deps;
  const found = await viewerProject(db, call.orgId, call.accountId, str(p, "project"));
  if (!found) return NOT_FOUND;
  const { project, role } = found;
  const memberRows = await db
    .selectFrom("project_members")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("project_id", "=", project.id)
    .orderBy("created_at")
    .execute();
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([project.owner_account_id, ...memberRows.map((m) => m.account_id)]);
  await dir.prefetchAgents(memberRows.filter((m) => m.default_agent_id).map((m) => m.account_id));
  const members: MemberRow[] = [];
  for (const m of memberRows) {
    members.push({
      person: dir.person(m.account_id),
      role: m.role,
      functionLabel: m.function_label,
      defaultAgent: await dir.agent(m.account_id, m.default_agent_id),
      canSetAgent:
        !project.archived &&
        m.role !== "guest" &&
        (role === "owner" || (m.account_id === call.accountId && role === "member")),
    });
  }
  const { types, statuses } = await workflowsOf(db, call.orgId, project.id);
  const head = {
    project: header(project, role, dir),
    types: types.map((t) => ({ ...t, statuses: (statuses.get(t.key) ?? []).map(statusInfo) })),
    canEdit: role === "owner",
  };
  const budget = new Budget();
  budget.take(head);
  const kept: MemberRow[] = [];
  const truncated = fill(budget, members, kept);
  return { ...head, members: kept, truncated };
}
