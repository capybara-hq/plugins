import type { ColumnType, Generated, Selectable } from "kysely";

type Json<T> = ColumnType<T, string, string>;
/** A jsonb column with a database default: written as a JSON string, optional on insert. */
type JsonDefault<T> = ColumnType<T, string | undefined, string>;

/** Who did something: a person, or an agent acting for a person in a conversation. */
export type Actor =
  | { accountId: string }
  | {
      accountId: string;
      agentId: string;
      conversationId: string;
      /**
       * Kernel-issued cause of the tool call behind the write. Staged events retain its chain
       * depth and self-trigger check. The item's history stores only the actor identity.
       */
      causeHandle?: string;
    };

export type ProjectRole = "owner" | "member" | "guest";
export type StatusCategory = "backlog" | "todo" | "in_progress" | "review" | "done" | "canceled";
export type LinkKind = "blocks" | "relates" | "duplicates";
export type DecisionKind = "question" | "gate";
/** What the executing agent is doing on an item (`run.lifecycle`). */
export type AgentState = "working" | "waiting" | "idle" | "declined";
export type DecisionState = "open" | "answered" | "canceled" | "expired";

export interface ProjectsTable {
  id: Generated<string>;
  org_id: string;
  key: string;
  name: string;
  description: Generated<string>;
  archived: Generated<boolean>;
  next_item_number: Generated<number>;
  owner_account_id: string;
  created_at: Generated<Date>;
}

export interface ProjectMembersTable {
  org_id: string;
  project_id: string;
  account_id: string;
  role: ProjectRole;
  function_label: string | null;
  default_agent_id: string | null;
  created_at: Generated<Date>;
}

export interface WorkflowsTable {
  id: Generated<string>;
  org_id: string;
  project_id: string;
  item_type: string;
  created_at: Generated<Date>;
}

export interface StatusesTable {
  id: Generated<string>;
  org_id: string;
  workflow_id: string;
  key: string;
  name_zh: string;
  name_en: string;
  category: StatusCategory;
  position: Generated<number>;
  next_keys: string[] | null;
  gate: Json<unknown> | null;
  default_assignment: Json<unknown> | null;
  created_at: Generated<Date>;
}

export interface ItemTypesTable {
  org_id: string;
  project_id: string;
  key: string;
  name_zh: string;
  name_en: string;
  icon: string | null;
  workflow_id: string | null;
  created_at: Generated<Date>;
}

export interface ItemsTable {
  id: Generated<string>;
  org_id: string;
  project_id: string;
  number: number;
  type: string;
  title: string;
  description: Generated<string>;
  status_key: string;
  requester_account_id: string;
  responsible_account_id: string | null;
  executing_agent_id: string | null;
  priority: Generated<number>;
  labels: Generated<string[]>;
  parent_id: string | null;
  /**
   * A `date` column: written as `YYYY-MM-DD`; node-postgres reads it as a local-midnight `Date`
   * (`dueDateOf` turns either back into the day).
   */
  due_date: Generated<Date | string | null>;
  fields: JsonDefault<Record<string, unknown>>;
  version: Generated<number>;
  agent_state: Generated<AgentState | null>;
  agent_conversation_id: Generated<string | null>;
  agent_state_at: Generated<Date | null>;
  assigned_version: Generated<number>;
  closed_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ItemWatchersTable {
  org_id: string;
  project_id: string;
  item_id: string;
  account_id: string;
}

export interface ItemLinksTable {
  org_id: string;
  from_id: string;
  to_id: string;
  kind: LinkKind;
  created_at: Generated<Date>;
}

export interface CommentsTable {
  id: Generated<string>;
  org_id: string;
  item_id: string;
  author: Json<Actor>;
  body: string;
  created_at: Generated<Date>;
}

export interface ActivityTable {
  id: Generated<string>;
  org_id: string;
  item_id: string;
  actor: Json<Actor>;
  kind: string;
  detail: JsonDefault<Record<string, unknown>>;
  created_at: Generated<Date>;
}

export interface ArtifactsTable {
  id: Generated<string>;
  org_id: string;
  item_id: string;
  kind: string;
  name: string;
  version: Generated<number>;
  url: string;
  author: Json<Actor>;
  created_at: Generated<Date>;
}

export type DecisionInboxPost = {
  accountId: string;
  step: "notify" | "remind" | "escalate";
} & ({ postKey: string } | { itemId: string });

export interface DecisionsTable {
  id: Generated<string>;
  org_id: string;
  item_id: string;
  kind: DecisionKind;
  asker: Json<Actor>;
  addressee_account_id: string;
  question: string;
  options: JsonDefault<unknown[]>;
  recommendation: Json<unknown> | null;
  blocking: Generated<boolean>;
  state: Generated<DecisionState>;
  answer: Json<unknown> | null;
  deadline_at: Date | null;
  gate_target: string | null;
  gate_from: string | null;
  address_gen: Generated<number>;
  stale_inbox_item_ids: Generated<string[]>;
  inbox_item_ids: Generated<string[]>;
  addressees: Generated<string[]>;
  inbox_posts: JsonDefault<DecisionInboxPost[]>;
  inbox_escalated: Generated<boolean>;
  created_at: Generated<Date>;
  answered_at: Date | null;
}

/** The tables of the `plugin_collab` schema (`ctx.db` is already scoped to it). */
export interface CollabDatabase {
  projects: ProjectsTable;
  project_members: ProjectMembersTable;
  workflows: WorkflowsTable;
  statuses: StatusesTable;
  item_types: ItemTypesTable;
  items: ItemsTable;
  item_links: ItemLinksTable;
  item_watchers: ItemWatchersTable;
  comments: CommentsTable;
  activity: ActivityTable;
  artifacts: ArtifactsTable;
  decisions: DecisionsTable;
}

export type Project = Selectable<ProjectsTable>;
export type ProjectMember = Selectable<ProjectMembersTable>;
export type Status = Selectable<StatusesTable>;
export type ItemType = Selectable<ItemTypesTable>;
export type Item = Selectable<ItemsTable>;
export type Comment = Selectable<CommentsTable>;
export type ItemLink = Selectable<ItemLinksTable>;
export type Artifact = Selectable<ArtifactsTable>;
export type Decision = Selectable<DecisionsTable>;
