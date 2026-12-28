import type { AvatarValue } from "@capybara-hq/plugin-sdk";

/** Text in both UI languages. */
export interface LocalText {
  zh: string;
  en: string;
}

/**
 * An avatar as the kernel gives it: a built-in preset, an image or none (the shape `Avatar`,
 * `AvatarStack` and `PrincipalPicker` take). A type-only import: the client bundle stays free of
 * the SDK.
 */
export type { AvatarValue };

/** A person; `name` falls back to the account id when the kernel does not know them (left the org). */
export interface PersonRef {
  id: string;
  name: string;
  avatar: AvatarValue;
}

/** An agent; `name` falls back to the agent id when it is no longer usable by its person. */
export interface AgentRef {
  id: string;
  name: string;
  avatar: AvatarValue;
}

/** Who did something: a person, or an agent acting for them. */
export interface ActorRef {
  person: PersonRef;
  agent: AgentRef | null;
}

/** The answer of a query for something hidden from the viewer or missing. */
export interface NotFound {
  notFound: true;
}

export type ProjectRole = "owner" | "member" | "guest";
export type StatusCategory = "backlog" | "todo" | "in_progress" | "review" | "done" | "canceled";
/**
 * What the executing agent is doing: the plugin's own record (`items.agent_state`), kept in step
 * with the kernel by the `run.lifecycle` observer. `working`: the newest conversation of the
 * executing pair (agent and responsible person) has a queued or running run.
 */
export type AgentState = "working" | "waiting" | "idle" | "declined";
export type LinkKind = "blocks" | "relates" | "duplicates";
export type DecisionKind = "question" | "gate";
export type DecisionState = "open" | "answered" | "canceled" | "expired";
/** Priority: 0 none, 1 urgent, 2 high, 3 medium (default), 4 low. */
export type Priority = 0 | 1 | 2 | 3 | 4;

/** Who confirms entry into a gated status (see the domain's `GateRule`). */
export type GateRule =
  | { confirmer: "requester" }
  | { confirmer: "responsible" }
  | { confirmer: "owner" }
  | { confirmer: "member"; accountId: string }
  | { confirmer: "function"; functionLabel: string };

/** Who an item entering a status is handed to (see the domain's `DefaultAssignmentRule`). */
export interface DefaultAssignmentRule {
  accountId?: string;
  functionLabel?: string;
  agentId?: string;
  /** Hand it to the resolved member's default agent. */
  memberAgent?: boolean;
}

/** A project as headers show it. */
export interface ProjectHeader {
  id: string;
  key: string;
  name: string;
  description: string;
  archived: boolean;
  /** The viewer's role in the project. */
  role: ProjectRole;
  owner: PersonRef;
}

/** An item type of a project. */
export interface ItemTypeInfo {
  key: string;
  name: LocalText;
  icon: string | null;
}

/** A status of an item type's workflow, in board order. */
export interface StatusInfo {
  key: string;
  name: LocalText;
  category: StatusCategory;
  /** The statuses an item here may move to (empty: any). */
  next: string[];
  gate: GateRule | null;
  defaultAssignment: DefaultAssignmentRule | null;
}

/**
 * Done / total of a set of items: `total` leaves canceled items out, `done` counts the items in a
 * done-category status.
 */
export interface Progress {
  done: number;
  total: number;
}

/** A face of a member stack: a person, or an agent working in the project. */
export interface MemberFace {
  kind: "person" | "agent";
  id: string;
  name: string;
  avatar: AvatarValue;
}

/** A short reference to another item. */
export interface ItemRef {
  id: string;
  key: string;
  title: string;
  statusKey: string;
  statusName: LocalText;
  statusCategory: StatusCategory;
}
