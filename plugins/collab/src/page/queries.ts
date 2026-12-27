import type { ExtensionContext, JsonValue } from "@capybara-hq/plugin-sdk";
import { AGENT_ITEMS, ITEM_PANEL, ITEM_PROPERTIES, PROJECTS } from "../constants.js";
import { collabDb } from "../store/db.js";
import { projectBoard, projectItems } from "./queries/board.js";
import { itemActivity, itemComment, itemConversations } from "./queries/item-activity.js";
import { itemDetail } from "./queries/item-detail.js";
import { projectSettings, projectsList } from "./queries/projects.js";
import { type Params, paramsOf, type QueryCall, type QueryDeps } from "./queries/shared.js";
import { agentItems, agentsUsable, itemByConversation, peopleSearch } from "./queries/surfaces.js";

export type { QueryCall, QueryDeps } from "./queries/shared.js";

type Handler = (deps: QueryDeps, call: QueryCall, p: Params) => Promise<unknown>;

/** The queries of each component (one `ctx.ui.query` handler per component). */
// capybara:allow-module-state read-only dispatch tables
const QUERIES: Record<string, Record<string, Handler>> = {
  [PROJECTS]: {
    "projects.list": projectsList,
    "project.board": projectBoard,
    "project.items": projectItems,
    "item.detail": itemDetail,
    "item.activity": itemActivity,
    "item.conversations": itemConversations,
    "item.comment": itemComment,
    "project.settings": projectSettings,
    "people.search": peopleSearch,
    "agents.usable": agentsUsable,
  },
  [ITEM_PANEL]: { "item.byConversation": itemByConversation },
  [ITEM_PROPERTIES]: { "item.byConversation": itemByConversation },
  [AGENT_ITEMS]: { "agent.items": agentItems },
};

/** Runs one query of a component; an unknown query name throws. */
export async function runQuery(
  deps: QueryDeps,
  component: string,
  call: QueryCall,
): Promise<JsonValue> {
  const handler = QUERIES[component]?.[call.query];
  if (!handler) throw new Error(`collab: unknown query ${call.query} of ${component}`);
  return (await handler(deps, call, paramsOf(call.params))) as JsonValue;
}

/** Registers the `ctx.ui.query` handler of every component (in `setup`). */
export function registerQueries(ctx: ExtensionContext): void {
  for (const component of Object.keys(QUERIES)) {
    ctx.ui.query(component, async (args) => {
      if (args.scope === "platform") throw new Error("collab: queries are org-scoped");
      return runQuery({ ctx, db: collabDb(ctx.db) }, component, args);
    });
  }
}
