import type { NotFound } from "./common.js";
import type {
  AgentItemsParams,
  AgentItemsResult,
  ItemActivityParams,
  ItemActivityResult,
  ItemByConversationParams,
  ItemByConversationResult,
  ItemCommentParams,
  ItemCommentResult,
  ItemConversationsParams,
  ItemConversationsResult,
  ItemDetailParams,
  ItemDetailResult,
} from "./items.js";
import type {
  AgentsUsableParams,
  AgentsUsableResult,
  PeopleSearchParams,
  PeopleSearchResult,
  ProjectBoardParams,
  ProjectBoardResult,
  ProjectItemsParams,
  ProjectItemsResult,
  ProjectSettingsParams,
  ProjectSettingsResult,
  ProjectsListParams,
  ProjectsListResult,
} from "./projects.js";

/** Every query's params and result, by name. */
export interface QueryMap {
  "projects.list": { params: ProjectsListParams; result: ProjectsListResult };
  "project.board": { params: ProjectBoardParams; result: ProjectBoardResult | NotFound };
  "project.items": { params: ProjectItemsParams; result: ProjectItemsResult | NotFound };
  "item.detail": { params: ItemDetailParams; result: ItemDetailResult | NotFound };
  "item.activity": { params: ItemActivityParams; result: ItemActivityResult | NotFound };
  "item.comment": { params: ItemCommentParams; result: ItemCommentResult | NotFound };
  "item.conversations": {
    params: ItemConversationsParams;
    result: ItemConversationsResult | NotFound;
  };
  "project.settings": { params: ProjectSettingsParams; result: ProjectSettingsResult | NotFound };
  "people.search": { params: PeopleSearchParams; result: PeopleSearchResult | NotFound };
  "agents.usable": { params: AgentsUsableParams; result: AgentsUsableResult | NotFound };
  "item.byConversation": { params: ItemByConversationParams; result: ItemByConversationResult };
  "agent.items": { params: AgentItemsParams; result: AgentItemsResult };
}
export type QueryName = keyof QueryMap;

/** The queries an item change refetches (actions put these in `invalidate`). */
// capybara:allow-module-state read-only constant
export const ITEM_QUERIES: readonly QueryName[] = [
  "project.board",
  "project.items",
  "item.detail",
  "item.activity",
  "item.byConversation",
  "agent.items",
  "projects.list",
];
