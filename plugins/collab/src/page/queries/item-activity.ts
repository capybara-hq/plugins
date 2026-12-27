import { type Selectable, type SqlBool, sql } from "kysely";
import type { CollabDb } from "../../store/db.js";
import type { ActivityTable } from "../../store/types.js";
import {
  ACTIVITY_PAGE_SIZE,
  type ActivityEntry,
  type AgentRef,
  type ItemActivityResult,
  type ItemCommentResult,
  type ItemConversationsResult,
  type NotFound,
  type PersonRef,
} from "../contract.js";
import { Directory } from "../people.js";
import { viewerItem } from "./helpers.js";
import {
  Budget,
  clipChars,
  fill,
  isoOf,
  NOT_FOUND,
  optStr,
  type Params,
  type QueryCall,
  type QueryDeps,
  QueryParamsError,
  str,
} from "./shared.js";

/** Comment bodies in the activity list are cut here (`clipped`; `item.comment` has the rest). */
const COMMENT_CLIP_CHARS = 4000;

type ActivityRow = Selectable<ActivityTable>;

/** Account and agent ids an activity entry's detail names (assignment pairs, addressees). */
function namedIn(detail: Record<string, unknown>): {
  people: string[];
  agents: [string | null, string][];
} {
  const people: string[] = [];
  const agents: [string | null, string][] = [];
  const visit = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const acc = typeof o.accountId === "string" ? o.accountId : null;
    if (acc) people.push(acc);
    if (typeof o.agentId === "string") agents.push([acc, o.agentId]);
  };
  visit(detail);
  visit(detail.from);
  visit(detail.to);
  if (typeof detail.addressee === "string") people.push(detail.addressee);
  return { people, agents };
}

async function loadActivityPage(
  db: CollabDb,
  orgId: string,
  itemId: string,
  before: string | undefined,
): Promise<ActivityRow[] | null> {
  let q = db
    .selectFrom("activity")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("item_id", "=", itemId);
  if (before) {
    // The cursor row's time as text keeps the microseconds a JS Date would drop.
    const cursor = await db
      .selectFrom("activity")
      .select(sql<string>`created_at::text`.as("t"))
      .where("org_id", "=", orgId)
      .where("item_id", "=", itemId)
      .where("id", "=", before)
      .executeTakeFirst();
    if (!cursor) return null;
    q = q.where(sql<SqlBool>`(created_at, id) < (${cursor.t}::timestamptz, ${before}::uuid)`);
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(ACTIVITY_PAGE_SIZE + 1)
    .execute();
}

async function loadCommentBodies(
  db: CollabDb,
  orgId: string,
  page: ActivityRow[],
): Promise<Map<string, string>> {
  const commentIds = page
    .filter((r) => r.kind === "commented" && typeof r.detail.commentId === "string")
    .map((r) => r.detail.commentId as string);
  if (commentIds.length === 0) return new Map();
  const comments = await db
    .selectFrom("comments")
    // Only the clipped part leaves the database (bodies can be 20 000 characters).
    .select(["id", sql<string>`left(body, ${COMMENT_CLIP_CHARS + 1})`.as("body")])
    .where("org_id", "=", orgId)
    .where("id", "in", commentIds)
    .execute();
  return new Map(comments.map((c) => [c.id, c.body]));
}

function commentFields(raw: string | undefined): { comment?: string; clipped?: true } {
  if (raw === undefined) return {};
  const body = clipChars(raw, COMMENT_CLIP_CHARS);
  return body.clipped ? { comment: body.text, clipped: true } : { comment: body.text };
}

async function formatActivityEntry(
  r: ActivityRow,
  bodies: Map<string, string>,
  dir: Directory,
): Promise<ActivityEntry> {
  const named = namedIn(r.detail);
  const people: Record<string, PersonRef> = {};
  for (const id of named.people) people[id] = dir.person(id);
  const agents: Record<string, AgentRef> = {};
  for (const [acc, id] of named.agents) {
    const a = await dir.agent(acc, id);
    if (a) agents[id] = a;
  }
  const raw = r.kind === "commented" ? bodies.get(String(r.detail.commentId)) : undefined;
  return {
    id: r.id,
    kind: r.kind,
    actor: await dir.actor(r.actor),
    at: isoOf(r.created_at),
    detail: r.detail,
    ...commentFields(raw),
    people,
    agents,
  };
}

export async function itemActivity(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ItemActivityResult | NotFound> {
  const { db } = deps;
  const found = await viewerItem(db, call.orgId, call.accountId, str(p, "key"));
  if (!found) return NOT_FOUND;
  const { item } = found;
  const before = optStr(p, "before");
  if (before !== undefined && !/^[0-9a-f-]{36}$/i.test(before)) {
    throw new QueryParamsError("before must be a cursor from an earlier page");
  }
  const rows = await loadActivityPage(db, call.orgId, item.id, before);
  if (!rows) return { entries: [], next: null };
  const page = rows.slice(0, ACTIVITY_PAGE_SIZE);
  const bodies = await loadCommentBodies(db, call.orgId, page);
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load(page.flatMap((r) => [r.actor.accountId, ...namedIn(r.detail).people]));
  const entries: ActivityEntry[] = [];
  const budget = new Budget();
  let cutAt: string | null = null;
  for (const r of page) {
    const entry = await formatActivityEntry(r, bodies, dir);
    if (!budget.take(entry)) {
      // The page ends here; the next one starts after the last entry that fit.
      cutAt = entries.at(-1)?.id ?? null;
      break;
    }
    entries.push(entry);
  }
  const more = cutAt !== null || rows.length > ACTIVITY_PAGE_SIZE;
  return { entries, next: more ? (entries.at(-1)?.id ?? null) : null };
}

/** `item.comment`: one comment's full body (the activity list clips long ones). */
export async function itemComment(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ItemCommentResult | NotFound> {
  const found = await viewerItem(deps.db, call.orgId, call.accountId, str(p, "key"));
  if (!found) return NOT_FOUND;
  const commentId = str(p, "commentId");
  if (!/^[0-9a-f-]{36}$/i.test(commentId)) return NOT_FOUND;
  const row = await deps.db
    .selectFrom("comments")
    .selectAll()
    .where("org_id", "=", call.orgId)
    .where("item_id", "=", found.item.id)
    .where("id", "=", commentId)
    .executeTakeFirst();
  if (!row) return NOT_FOUND;
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load([row.author.accountId]);
  return {
    id: row.id,
    body: row.body,
    author: await dir.actor(row.author),
    at: isoOf(row.created_at),
  };
}

export async function itemConversations(
  deps: QueryDeps,
  call: QueryCall,
  p: Params,
): Promise<ItemConversationsResult | NotFound> {
  const found = await viewerItem(deps.db, call.orgId, call.accountId, str(p, "key"));
  if (!found) return NOT_FOUND;
  const list = await deps.ctx.conversations.bySubject({
    orgId: call.orgId,
    subject: { kind: "item", id: found.item.id },
  });
  const dir = new Directory(deps.ctx, call.orgId);
  await dir.load(list.map((c) => c.ownerAccountId));
  const conversations = [];
  for (const c of list) {
    conversations.push({
      id: c.id,
      owner: dir.person(c.ownerAccountId),
      agent: (await dir.agent(c.ownerAccountId, c.agentId)) as AgentRef,
      state: c.state,
      lastActivityAt: c.lastActivityAt,
    });
  }
  const kept: ItemConversationsResult["conversations"] = [];
  const truncated = fill(new Budget(), conversations, kept);
  return { conversations: kept, truncated };
}
