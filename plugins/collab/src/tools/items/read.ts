import type { ToolCallContext, ToolResult, ToolSpec } from "@capybara-hq/plugin-sdk";
import { guarded, itemByKey, namesOf, optStr, personOf, str, type ToolDeps } from "../common.js";
import { itemLine, keyOf, result } from "../format.js";
import { renderItem } from "./render.js";
import { KEY_PROP } from "./schema.js";

const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;

const ITEM_SEARCH: ToolSpec = {
  name: "item_search",
  title: "Search items",
  description:
    "Search the tracker items (requirements, tasks, bugs) of the projects you are a member of.\n" +
    "Filter by project key, words in the title, status key, item type, or items your person is " +
    "responsible for; open items only unless includeClosed is true or a closed status is asked for. " +
    "Returns one line per item with its key, status, assignment and version, newest change first. " +
    "Use item_get for an item's full details.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: 'A project key, e.g. "CAP".' },
      query: { type: "string", maxLength: 200, description: "Words in the title or an item key." },
      status: { type: "string", description: 'A status key, e.g. "in_progress" or "review".' },
      type: { type: "string", description: 'An item type: "requirement", "task" or "bug".' },
      assignedToMe: {
        type: "boolean",
        description: "Only items your person is responsible for.",
      },
      includeClosed: { type: "boolean", description: "Also done and canceled items." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: SEARCH_MAX_LIMIT,
        description: `Most items to return (1 to ${SEARCH_MAX_LIMIT}, default ${SEARCH_DEFAULT_LIMIT}).`,
      },
    },
    additionalProperties: false,
  },
  keyArgs: ["project", "query", "status"],
  annotations: { readOnlyHint: true },
  defaultPolicy: "allow",
};

const ITEM_GET: ToolSpec = {
  name: "item_get",
  title: "Read item",
  description:
    "Read one tracker item in full: fields, description, status and allowed next statuses, " +
    "assignment, children, links, artifacts, open decisions, recent comments and the last 20 " +
    "activity entries, plus the version to pass to a write.\n" +
    "Use it before changing an item and whenever a write reports a version conflict.",
  inputSchema: {
    type: "object",
    properties: { key: KEY_PROP },
    required: ["key"],
    additionalProperties: false,
  },
  keyArgs: ["key"],
  annotations: { readOnlyHint: true },
  defaultPolicy: "allow",
};

function buildSearchQuery(
  deps: ToolDeps,
  orgId: string,
  person: string,
  input: Record<string, unknown>,
) {
  let q = deps.db
    .selectFrom("items as i")
    .innerJoin("projects as p", "p.id", "i.project_id")
    .innerJoin("project_members as m", (j) =>
      j.onRef("m.project_id", "=", "p.id").on("m.account_id", "=", person),
    )
    .selectAll("i")
    .select("p.key as project_key")
    .where("i.org_id", "=", orgId)
    .where("p.org_id", "=", orgId)
    .where("m.org_id", "=", orgId);
  const project = optStr(input, "project");
  if (project) q = q.where("p.key", "=", project.trim().toUpperCase());
  const status = optStr(input, "status");
  if (status) q = q.where("i.status_key", "=", status);
  else if (input.includeClosed !== true) q = q.where("i.closed_at", "is", null);
  const type = optStr(input, "type");
  if (type) q = q.where("i.type", "=", type);
  if (input.assignedToMe === true) q = q.where("i.responsible_account_id", "=", person);
  const words = optStr(input, "query")?.trim();
  if (words) {
    const keyMatch = /^([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})$/.exec(words);
    if (keyMatch?.[1] && keyMatch[2]) {
      q = q
        .where("p.key", "=", keyMatch[1].toUpperCase())
        .where("i.number", "=", Number(keyMatch[2]));
    } else {
      const pattern = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      q = q.where("i.title", "ilike", pattern);
    }
  }
  return q;
}

async function handleItemSearch(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const person = personOf(call);
  const limit =
    typeof input.limit === "number"
      ? Math.min(Math.max(1, Math.trunc(input.limit)), SEARCH_MAX_LIMIT)
      : SEARCH_DEFAULT_LIMIT;
  const rows = await buildSearchQuery(deps, call.orgId, person, input)
    .orderBy("i.updated_at", "desc")
    .limit(limit)
    .execute();
  if (rows.length === 0) {
    return result(
      "No items match. Widen the filters (includeClosed, another project), or check project_list for the projects you can see.",
    );
  }
  const names = await namesOf(
    deps,
    call.orgId,
    rows.map((r) => r.responsible_account_id),
  );
  const lines = rows.map((r) => itemLine(r.project_key, r, names));
  const more =
    rows.length === limit ? `\nShowing the first ${limit}; narrow the filters for more.` : "";
  return result(`${rows.length} items:\n${lines.join("\n")}${more}`, {
    zh: `找到 ${rows.length} 个事项`,
    en: `Found ${rows.length} items`,
  });
}

async function handleItemGet(
  deps: ToolDeps,
  input: Record<string, unknown>,
  call: ToolCallContext,
): Promise<ToolResult> {
  const { db } = deps;
  const person = personOf(call);
  const { item, project } = await itemByKey(db, call.orgId, person, str(input, "key"));
  const key = keyOf(project.key, item);
  return result(await renderItem(deps, call.orgId, person, project, item), {
    zh: `读取了 ${key}`,
    en: `Read ${key}`,
  });
}

/** Registers the read-only item tools (`item_search`, `item_get`). */
export function registerItemReadTools(deps: ToolDeps): void {
  const { ctx } = deps;
  ctx.tools.register(
    ITEM_SEARCH,
    guarded((input, call) => handleItemSearch(deps, input, call)),
  );
  ctx.tools.register(
    ITEM_GET,
    guarded((input, call) => handleItemGet(deps, input, call)),
  );
}
