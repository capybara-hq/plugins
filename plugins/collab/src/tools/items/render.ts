import type { Selectable } from "kysely";
import { dueDateOf } from "../../domain/due.js";
import { loadItem } from "../../domain/internal.js";
import { statusesForType } from "../../domain/workflow.js";
import type {
  ActivityTable,
  Artifact,
  Comment,
  Decision,
  Item,
  LinkKind,
  Project,
  Status,
} from "../../store/types.js";
import { namesOf, type ToolDeps, usableAgents } from "../common.js";
import {
  actorLabel,
  agentLabel,
  itemLine,
  keyOf,
  nextStatuses,
  PRIORITY_NAMES,
  personLabel,
  statusLabel,
} from "../format.js";

const ACTIVITY_SHOWN = 20;
const COMMENTS_SHOWN = 10;
const COMMENT_CHARS_SHOWN = 2000;
const CHILDREN_SHOWN = 50;
const ARTIFACTS_SHOWN = 30;

/** Links of the item, both directions, with the other item's key (hidden ones are not named). */
async function linksOf(
  deps: ToolDeps,
  orgId: string,
  person: string,
  item: Item,
): Promise<string[]> {
  const side = (outgoing: boolean) =>
    deps.db
      .selectFrom("item_links as l")
      .innerJoin("items as i", "i.id", outgoing ? "l.to_id" : "l.from_id")
      .innerJoin("projects as p", "p.id", "i.project_id")
      .leftJoin("project_members as m", (j) =>
        j.onRef("m.project_id", "=", "p.id").on("m.account_id", "=", person),
      )
      .select(["l.kind", "i.number", "i.title", "i.status_key", "p.key", "m.role"])
      .where("l.org_id", "=", orgId)
      .where(outgoing ? "l.from_id" : "l.to_id", "=", item.id)
      .orderBy("l.created_at")
      .execute();
  const [out, inc] = await Promise.all([side(true), side(false)]);
  const verbs: Record<LinkKind, [string, string]> = {
    blocks: ["blocks", "blocked by"],
    duplicates: ["duplicates", "duplicated by"],
    relates: ["relates to", "relates to"],
  };
  const line = (r: (typeof out)[number], outgoing: boolean) => {
    const other = r.role
      ? `${r.key}-${r.number} ${r.status_key} "${r.title}"`
      : "an item you cannot see";
    return `- ${verbs[r.kind][outgoing ? 0 : 1]} ${other}`;
  };
  return [...out.map((r) => line(r, true)), ...inc.map((r) => line(r, false))];
}

function activityDetail(
  kind: string,
  d: Record<string, unknown>,
  names: Map<string, string>,
): string {
  const pair = (p: unknown) => {
    const v = p as { accountId?: string | null; agentId?: string | null } | undefined;
    return `${personLabel(names, v?.accountId ?? null)} / agent ${v?.agentId ?? "none"}`;
  };
  switch (kind) {
    case "status_changed":
      return ` ${String(d.from)} -> ${String(d.to)}${d.auto ? " (automatic)" : ""}`;
    case "assigned":
      return ` from ${pair(d.from)} to ${pair(d.to)}`;
    case "updated":
      return Array.isArray(d.changedFields) ? ` ${d.changedFields.join(", ")}` : "";
    case "gate_requested":
      return ` to "${String(d.to)}", waiting on ${personLabel(names, String(d.addressee))}`;
    case "artifact_attached":
      return ` "${String(d.name)}" v${String(d.version)}`;
    case "linked":
      return ` ${String(d.kind)}`;
    case "default_agent_dropped":
      return ` agent ${String(d.agentId)} for ${personLabel(names, String(d.accountId))}: ${String(d.reason)}`;
    default:
      return "";
  }
}

function formatHeaderLines(
  project: Project,
  item: Item,
  statuses: Status[],
  parent: Item | null,
  names: Map<string, string>,
  agents: Map<string, string>,
): string[] {
  const key = keyOf(project.key, item);
  const agentState = item.executing_agent_id && item.agent_state ? ` (${item.agent_state})` : "";
  const lines = [
    `${key} [${item.type}] "${item.title}" (version ${item.version})`,
    `Project: ${project.key} "${project.name}"`,
    `Status: ${statusLabel(statuses, item.status_key)}; allowed next: ${nextStatuses(statuses, item.status_key).join(", ") || "none"}`,
    `Responsible: ${personLabel(names, item.responsible_account_id)}; agent: ${agentLabel(agents, item.executing_agent_id)}${agentState}`,
    `Requested by: ${personLabel(names, item.requester_account_id)}`,
    `Priority: ${item.priority} (${PRIORITY_NAMES[item.priority] ?? "?"}); labels: ${item.labels.join(", ") || "none"}`,
  ];
  const due = dueDateOf(item);
  if (due) lines.push(`Due: ${due}`);
  if (parent) lines.push(`Parent: ${keyOf(project.key, parent)} "${parent.title}"`);
  if (Object.keys(item.fields).length > 0) lines.push(`Fields: ${JSON.stringify(item.fields)}`);
  lines.push("", "Description:", item.description || "(none)");
  return lines;
}

function appendRelatedSections(
  lines: string[],
  projectKey: string,
  children: Item[],
  links: string[],
  artifacts: Artifact[],
  decisions: Decision[],
  names: Map<string, string>,
): void {
  if (children.length > 0) {
    lines.push("", `Children (${children.length}):`);
    for (const c of children) lines.push(itemLine(projectKey, c, names));
  }
  if (links.length > 0) lines.push("", "Links:", ...links);
  if (artifacts.length > 0) {
    lines.push("", "Artifacts:");
    for (const a of artifacts) {
      lines.push(`- "${a.name}" v${a.version} (${a.kind}): ${a.url ?? "stored document"}`);
    }
  }
  if (decisions.length > 0) {
    lines.push("", "Open decisions:");
    for (const d of decisions) {
      const gate = d.gate_target ? `, gate to "${d.gate_target}"` : "";
      lines.push(
        `- ${d.id}: "${d.question}" waiting on ${personLabel(names, d.addressee_account_id)}${d.blocking ? " (blocking)" : ""}${gate}`,
      );
    }
  }
}

function appendHistorySections(
  lines: string[],
  comments: Comment[],
  activity: Selectable<ActivityTable>[],
  names: Map<string, string>,
): void {
  if (comments.length > 0) {
    lines.push("", `Recent comments (newest first, up to ${COMMENTS_SHOWN}):`);
    for (const c of comments) {
      const body =
        c.body.length > COMMENT_CHARS_SHOWN ? `${c.body.slice(0, COMMENT_CHARS_SHOWN)}…` : c.body;
      lines.push(`- ${c.created_at.toISOString()} ${actorLabel(names, c.author)}: ${body}`);
    }
  }
  if (activity.length > 0) {
    lines.push("", `Activity (newest first, up to ${ACTIVITY_SHOWN}):`);
    for (const a of activity) {
      lines.push(
        `- ${a.created_at.toISOString()} ${actorLabel(names, a.actor)} ${a.kind}${activityDetail(a.kind, a.detail, names)}`,
      );
    }
  }
}

/** The item in full, as item_get returns it. */
export async function renderItem(
  deps: ToolDeps,
  orgId: string,
  person: string,
  project: Project,
  item: Item,
): Promise<string> {
  const { db } = deps;
  const statuses = await statusesForType(db, orgId, project.id, item.type);
  const [children, artifacts, decisions, comments, activity, links] = await Promise.all([
    db
      .selectFrom("items")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("parent_id", "=", item.id)
      .orderBy("number")
      .limit(CHILDREN_SHOWN)
      .execute(),
    db
      .selectFrom("artifacts")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .orderBy("name")
      .orderBy("version", "desc")
      .limit(ARTIFACTS_SHOWN)
      .execute(),
    db
      .selectFrom("decisions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .where("state", "=", "open")
      .orderBy("created_at")
      .execute(),
    db
      .selectFrom("comments")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .orderBy("created_at", "desc")
      .limit(COMMENTS_SHOWN)
      .execute(),
    db
      .selectFrom("activity")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(ACTIVITY_SHOWN)
      .execute(),
    linksOf(deps, orgId, person, item),
  ]);
  const parent = item.parent_id ? await loadItem(db, orgId, item.parent_id) : null;
  const names = await namesOf(deps, orgId, [
    item.requester_account_id,
    item.responsible_account_id,
    ...decisions.map((d) => d.addressee_account_id),
    ...comments.map((c) => c.author.accountId),
    ...activity.map((a) => a.actor.accountId),
    ...children.map((c) => c.responsible_account_id),
  ]);
  const agents = item.responsible_account_id
    ? await usableAgents(deps.ctx, orgId, item.responsible_account_id).catch(
        () => new Map<string, string>(),
      )
    : new Map<string, string>();
  const lines = formatHeaderLines(project, item, statuses, parent, names, agents);
  appendRelatedSections(lines, project.key, children, links, artifacts, decisions, names);
  appendHistorySections(lines, comments, activity, names);
  return lines.join("\n");
}
