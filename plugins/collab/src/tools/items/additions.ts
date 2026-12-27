import {
  type ToolCallContext,
  ToolError,
  type ToolResult,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { attachArtifact, comment, link } from "../../domain/items.js";
import { setItemWatching } from "../../domain/watchers.js";
import type { LinkKind } from "../../store/types.js";
import {
  guarded,
  itemByKey,
  personOf,
  stillAssignedGuard,
  str,
  type ToolDeps,
  writing,
} from "../common.js";
import { keyOf, result } from "../format.js";
import { KEY_PROP } from "./schema.js";

const WATCH_ITEM: ToolSpec = {
  name: "watch_item",
  title: "Follow or unfollow item",
  description:
    "Follow or unfollow a tracker item for the person who owns this conversation. " +
    "Following sends them inbox notices for changes to the item's status, comments and decision answers.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      watching: { type: "boolean", description: "True to follow the item, false to unfollow it." },
    },
    required: ["key", "watching"],
    additionalProperties: false,
  },
  keyArgs: ["key"],
  annotations: { idempotentHint: true },
  defaultPolicy: "allow",
};

const ITEM_COMMENT: ToolSpec = {
  name: "item_comment",
  title: "Comment on item",
  description:
    "Add a comment to a tracker item, seen by the project members and the item's agents.\n" +
    "Use it to report progress, findings or questions that need no answer; use decisions for " +
    "questions a person must answer.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      body: { type: "string", maxLength: 20000, description: "The comment, in Markdown." },
    },
    required: ["key", "body"],
    additionalProperties: false,
  },
  keyArgs: ["key"],
  defaultPolicy: "allow",
};

const ITEM_LINK: ToolSpec = {
  name: "item_link",
  title: "Link items",
  description:
    "Link two tracker items: key blocks to, key relates to to, or key duplicates to.\n" +
    "Use it to record dependencies and duplicates (a bug found while testing a task relates to " +
    "that task). Linking twice is a no-op. Use parent in item_create or item_update for children.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      to: { type: "string", description: 'The other item key, e.g. "CAP-19".' },
      kind: {
        type: "string",
        enum: ["blocks", "relates", "duplicates"],
        description: "The link kind.",
      },
    },
    required: ["key", "to", "kind"],
    additionalProperties: false,
  },
  keyArgs: ["key", "kind", "to"],
  defaultPolicy: "allow",
};

const ARTIFACT_ATTACH: ToolSpec = {
  name: "artifact_attach",
  title: "Attach artifact",
  description:
    "Attach a link artifact to a tracker item, e.g. a pull request, a design document or a test " +
    "report published elsewhere.\n" +
    "Attaching again under the same name adds its next version. Use item_comment for short notes; " +
    "write longer text such as a PRD into the item description with item_update.",
  inputSchema: {
    type: "object",
    properties: {
      key: KEY_PROP,
      kind: {
        type: "string",
        maxLength: 50,
        description: 'What it is, e.g. "prd", "design", "test_plan", "pr", "report".',
      },
      name: { type: "string", maxLength: 200, description: 'A name, e.g. "PRD" or "PR #12".' },
      url: { type: "string", description: "An absolute http(s) URL." },
    },
    required: ["key", "kind", "name", "url"],
    additionalProperties: false,
  },
  keyArgs: ["key", "name"],
  defaultPolicy: "allow",
};

async function handleWatchItem(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  if (typeof input.watching !== "boolean") throw new ToolError("Pass true or false for watching.");
  const accountId = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, accountId, str(input, "key"));
  const watching = await setItemWatching(db, call.orgId, { accountId }, item.id, input.watching);
  return result(`${watching ? "Following" : "Unfollowed"} ${keyOf(project.key, item)}.`);
}

async function handleItemComment(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  await writing(deps, call, (actor) =>
    comment(db, call.orgId, actor, item.id, str(input, "body"), {
      guard: stillAssignedGuard(deps, call),
    }),
  );
  const key = keyOf(project.key, item);
  return result(`Commented on ${key}.`, { zh: `评论了 ${key}`, en: `Commented on ${key}` });
}

async function handleItemLink(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  const person = personOf(call);
  const from = await itemByKey(db, call.orgId, person, str(input, "key"));
  const to = await itemByKey(db, call.orgId, person, str(input, "to"));
  const kind = str(input, "kind") as LinkKind;
  await writing(deps, call, (actor) =>
    link(
      db,
      call.orgId,
      actor,
      { fromId: from.item.id, toId: to.item.id, kind },
      { guard: stillAssignedGuard(deps, call) },
    ),
  );
  const a = keyOf(from.project.key, from.item);
  const b = keyOf(to.project.key, to.item);
  return result(`Linked: ${a} ${kind} ${b}.`, {
    zh: `关联了 ${a} 与 ${b}`,
    en: `Linked ${a} and ${b}`,
  });
}

async function handleArtifactAttach(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  const artifact = await writing(deps, call, (actor) =>
    attachArtifact(
      db,
      call.orgId,
      actor,
      item.id,
      { kind: str(input, "kind"), name: str(input, "name"), url: str(input, "url") },
      { guard: stillAssignedGuard(deps, call) },
    ),
  );
  const key = keyOf(project.key, item);
  return result(`Attached "${artifact.name}" v${artifact.version} to ${key}.`, {
    zh: `为 ${key} 附加了「${artifact.name}」`,
    en: `Attached "${artifact.name}" to ${key}`,
  });
}

/** Registers the `watch_item` tool. */
export function registerWatchItemTool(deps: ToolDeps): void {
  deps.ctx.tools.register(
    WATCH_ITEM,
    guarded((input, call) => handleWatchItem(deps, input, call)),
  );
}

/** Registers the item addition tools (`item_comment`, `item_link`, `artifact_attach`). */
export function registerItemAdditionTools(deps: ToolDeps): void {
  const { ctx } = deps;
  ctx.tools.register(
    ITEM_COMMENT,
    guarded((input, call) => handleItemComment(deps, input, call)),
  );
  ctx.tools.register(
    ITEM_LINK,
    guarded((input, call) => handleItemLink(deps, input, call)),
  );
  ctx.tools.register(
    ARTIFACT_ATTACH,
    guarded((input, call) => handleArtifactAttach(deps, input, call)),
  );
}
