import { stageEvent } from "../../events/effects.js";
import { type CollabDb, mutate } from "../../store/db.js";
import type { Actor, Artifact, Comment, Item, LinkKind } from "../../store/types.js";
import { canSee, requireRole } from "../access.js";
import { CollabError } from "../errors.js";
import { actorJson, addActivity, loadItem, loadProject } from "../internal.js";
import { statusesForType } from "../workflow.js";
import { categoryOf } from "./shared.js";
import { checkArtifactUrl, MAX_COMMENT_CHARS } from "./validate.js";

/**
 * A check run inside an addition's transaction after the item row is locked, e.g. that the
 * writing agent still works on the item. It throws to refuse.
 */
export type AdditionGuard = (tx: CollabDb, item: Item) => Promise<void>;

/** Options of comment, link and attachArtifact. */
export interface AdditionOptions {
  guard?: AdditionGuard;
}

/**
 * The item a comment, link or artifact is added to, with the context its event needs. The item
 * row is locked `FOR NO KEY UPDATE` (reads go on; an assignment's UPDATE waits, and vice versa),
 * so the guard and the insert see the assignment that holds while they commit. These additions
 * do not conflict with edits, so they leave the version alone (their events key on their own ids).
 */
async function additionContext(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  guard?: AdditionGuard,
) {
  const item = await tx
    .selectFrom("items")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", itemId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!item) throw new CollabError("not_found", "Item not found.");
  await requireRole(tx, orgId, actor.accountId, item.project_id, "write");
  if (guard) await guard(tx, item);
  const project = await loadProject(tx, orgId, item.project_id);
  const statuses = await statusesForType(tx, orgId, item.project_id, item.type);
  return {
    item,
    base: {
      actor,
      projectKey: project.key,
      statusCategory: categoryOf(statuses, item.status_key),
    },
  };
}

/** Adds a comment to the item. */
export async function comment(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  body: string,
  opts: AdditionOptions = {},
): Promise<Comment> {
  if (!body.trim()) throw new CollabError("invalid_input", "The comment must not be empty.");
  if (body.length > MAX_COMMENT_CHARS) {
    throw new CollabError(
      "invalid_input",
      `A comment must be at most ${MAX_COMMENT_CHARS} characters.`,
    );
  }
  return mutate(db, async (tx) => {
    const { item, base } = await additionContext(tx, orgId, actor, itemId, opts.guard);
    const row = await tx
      .insertInto("comments")
      .values({ org_id: orgId, item_id: item.id, author: actorJson(actor), body })
      .returningAll()
      .executeTakeFirstOrThrow();
    await addActivity(tx, orgId, item.id, actor, "commented", { commentId: row.id });
    await stageEvent(tx, orgId, "item.commented", item, {
      ...base,
      dedupeKey: `item.commented-${row.id}`,
      detail: { comment: body },
    });
    return row;
  });
}

/** Links two items (`blocks`, `relates`, `duplicates`); linking twice is a no-op. */
export async function link(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  input: { fromId: string; toId: string; kind: LinkKind },
  opts: AdditionOptions = {},
): Promise<void> {
  if (input.fromId === input.toId) {
    throw new CollabError("invalid_input", "An item cannot be linked to itself.");
  }
  await mutate(db, async (tx) => {
    const { item: from, base } = await additionContext(tx, orgId, actor, input.fromId, opts.guard);
    const to = await loadItem(tx, orgId, input.toId);
    if (!(await canSee(tx, orgId, actor.accountId, to.project_id))) {
      throw new CollabError("not_found", "Item not found.");
    }
    const inserted = await tx
      .insertInto("item_links")
      .values({ org_id: orgId, from_id: from.id, to_id: to.id, kind: input.kind })
      .onConflict((oc) => oc.doNothing())
      .returning("from_id")
      .executeTakeFirst();
    if (!inserted) return;
    const activityId = await addActivity(tx, orgId, from.id, actor, "linked", {
      to: to.id,
      kind: input.kind,
    });
    await stageEvent(tx, orgId, "item.updated", from, {
      ...base,
      changedFields: ["links"],
      dedupeKey: `item.updated-link-${activityId}`,
    });
  });
}

/**
 * Attaches a link (an http(s) URL) to the item; a new one under an existing name is its next
 * version.
 */
export async function attachArtifact(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  itemId: string,
  input: { kind: string; name: string; url: string },
  opts: AdditionOptions = {},
): Promise<Artifact> {
  if (!input.name.trim()) throw new CollabError("invalid_input", "The artifact needs a name.");
  checkArtifactUrl(input.url);
  return mutate(db, async (tx) => {
    // The item lock (additionContext) also gives concurrent attachments of one name distinct
    // versions; the item's own version stays.
    const { item, base } = await additionContext(tx, orgId, actor, itemId, opts.guard);
    const latest = await tx
      .selectFrom("artifacts")
      .select((eb) => eb.fn.max("version").as("v"))
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .where("name", "=", input.name)
      .executeTakeFirst();
    const row = await tx
      .insertInto("artifacts")
      .values({
        org_id: orgId,
        item_id: item.id,
        kind: input.kind,
        name: input.name,
        version: (latest?.v ?? 0) + 1,
        url: input.url,
        author: actorJson(actor),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await addActivity(tx, orgId, item.id, actor, "artifact_attached", {
      artifactId: row.id,
      name: row.name,
      version: row.version,
    });
    await stageEvent(tx, orgId, "item.updated", item, {
      ...base,
      changedFields: ["artifacts"],
      dedupeKey: `item.updated-artifact-${row.id}`,
    });
    return row;
  });
}
