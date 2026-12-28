import type {
  ActorRef,
  AgentRef,
  AgentState,
  DecisionKind,
  DecisionState,
  ItemRef,
  ItemTypeInfo,
  LinkKind,
  LocalText,
  PersonRef,
  Priority,
  Progress,
  ProjectHeader,
  StatusCategory,
  StatusInfo,
} from "./common.js";

/** Entries per `item.activity` page. */
export const ACTIVITY_PAGE_SIZE = 50;

/** `item.detail`: everything the item page shows except the activity. */
export interface ItemDetailParams {
  /** `<PROJECT>-<n>`. */
  key: string;
}
export interface ItemDetailResult {
  project: ProjectHeader;
  item: ItemDetail;
  type: ItemTypeInfo;
  /** The item type's workflow, in board order. */
  statuses: StatusInfo[];
  parent: ItemRef | null;
  children: ItemRef[];
  /** All the children (not only the ones listed), see {@link Progress}. */
  childProgress: Progress;
  /** The tab counts: everything the item has, not only what this result lists. */
  counts: ItemCounts;
  links: ItemLinkRow[];
  artifacts: ArtifactRow[];
  /** Newest first: open ones, then up to 20 closed ones. */
  decisions: DecisionRow[];
  canEdit: boolean;
  watching: boolean;
  /** Some decisions, children, links or artifacts were left out (size budget). */
  truncated?: boolean;
}
export interface ItemCounts {
  /** History entries (`item.activity`). */
  activity: number;
  artifacts: number;
  /** Decisions in every state. */
  decisions: number;
  /** Conversations serving the item (`item.conversations`); null when the kernel could not say. */
  conversations: number | null;
}
export interface ItemDetail {
  id: string;
  key: string;
  type: string;
  title: string;
  /** Markdown. */
  description: string;
  statusKey: string;
  priority: Priority;
  /** Calendar day `YYYY-MM-DD`, or null when unset. */
  dueDate: string | null;
  labels: string[];
  version: number;
  requester: PersonRef;
  responsible: PersonRef | null;
  agent: AgentRef | null;
  agentState: AgentState | null;
  agentStateAt: string | null;
  /** The executing agent has a run going (`agentState` is `working`, see {@link AgentState}). */
  running: boolean;
  /** The conversation the agent last worked in (a link target), if known. */
  agentConversationId: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ItemLinkRow {
  kind: LinkKind;
  /** `out`: this item → other (e.g. this blocks other); `in`: other → this. */
  direction: "out" | "in";
  item: ItemRef;
}
export interface ArtifactRow {
  id: string;
  kind: string;
  name: string;
  version: number;
  /** An http(s) link. */
  url: string;
  author: ActorRef;
  createdAt: string;
}
export interface DecisionOption {
  id: string;
  label: string;
}
export interface DecisionRow {
  id: string;
  kind: DecisionKind;
  question: string;
  options: DecisionOption[];
  recommendation: { optionId: string; why: string } | null;
  blocking: boolean;
  state: DecisionState;
  asker: ActorRef;
  /** Who it waits on now (re-addressed when they left). */
  addressee: PersonRef;
  answer: { optionId: string | null; text: string | null; by: PersonRef | null } | null;
  /** Gates: the status the request moves the item to. */
  gateTarget: string | null;
  deadlineAt: string | null;
  createdAt: string;
  answeredAt: string | null;
  /** The viewer may answer it now (open, and they are its addressee or a confirmer). */
  canAnswer: boolean;
}

/** `item.activity`: the item's history, newest first, 50 per page. */
export interface ItemActivityParams {
  key: string;
  /** The `next` cursor of the previous page. */
  before?: string;
}
export interface ItemActivityResult {
  entries: ActivityEntry[];
  /** Cursor for older entries (a page may end early at the size budget); null at the start. */
  next: string | null;
}

/** `item.comment`: one comment in full. */
export interface ItemCommentParams {
  key: string;
  commentId: string;
}
export interface ItemCommentResult {
  id: string;
  /** Markdown. */
  body: string;
  author: ActorRef;
  at: string;
}
/** Activity kinds the domain records (others may appear later: render them generically). */
export type ActivityKind =
  | "created"
  | "updated"
  | "status_changed"
  | "assigned"
  | "commented"
  | "linked"
  | "artifact_attached"
  | "gate_requested"
  | "decision_asked"
  | "decision_answered"
  | "decision_canceled"
  | "decision_expired"
  | "default_agent_dropped"
  | "handoff_unresolved"
  | "agent_declined";
export interface ActivityEntry {
  id: string;
  kind: ActivityKind | (string & {});
  actor: ActorRef;
  at: string;
  /** The raw detail the domain stored (status keys, ids, changed fields...). */
  detail: Record<string, unknown>;
  /** `commented`: the comment's Markdown body (at most 4 000 characters, see `clipped`). */
  comment?: string;
  /** The body was cut; `item.comment` with `detail.commentId` returns all of it. */
  clipped?: boolean;
  /**
   * People and agents the detail names (assignment from / to, addressees), resolved for display;
   * keyed by account id / agent id.
   */
  people: Record<string, PersonRef>;
  agents: Record<string, AgentRef>;
}

/** `item.conversations`: the conversations serving the item (metadata only). */
export interface ItemConversationsParams {
  key: string;
}
export interface ItemConversationsResult {
  conversations: ItemConversationRow[];
  truncated?: boolean;
}
export interface ItemConversationRow {
  id: string;
  owner: PersonRef;
  agent: AgentRef;
  state: "idle" | "running" | "waiting";
  lastActivityAt: string;
}

// ---------------------------------------------------------------------------------------------
// Queries of the conversation components (item-panel, item-properties) and agent-items
// ---------------------------------------------------------------------------------------------

/** `item.byConversation` (item-panel, item-properties): the item the open conversation serves. */
export type ItemByConversationParams = Record<string, never>;
export interface ItemByConversationResult {
  /** Null when the conversation serves no collab item, or the viewer cannot see it. */
  item: PanelItem | null;
  /** Some open decisions were left out (size budget). */
  truncated?: boolean;
}
export interface PanelItem {
  id: string;
  key: string;
  title: string;
  projectKey: string;
  projectName: string;
  type: ItemTypeInfo;
  statusKey: string;
  statusName: LocalText;
  statusCategory: StatusCategory;
  priority: Priority;
  /** Calendar day `YYYY-MM-DD`, or null when unset. */
  dueDate: string | null;
  labels: string[];
  version: number;
  responsible: PersonRef | null;
  agent: AgentRef | null;
  agentState: AgentState | null;
  openDecisions: DecisionRow[];
  canEdit: boolean;
}

/** `agent.items` (agent-items): open items the agent executes, in projects the viewer sees. */
export type AgentItemsParams = Record<string, never>;
export interface AgentItemsResult {
  items: AgentItemRow[];
  truncated?: boolean;
}
export interface AgentItemRow {
  id: string;
  key: string;
  title: string;
  projectKey: string;
  statusKey: string;
  statusName: LocalText;
  statusCategory: StatusCategory;
  responsible: PersonRef | null;
  agentState: AgentState | null;
  updatedAt: string;
}
