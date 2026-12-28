import type {
  AgentRef,
  AgentState,
  ItemTypeInfo,
  LocalText,
  MemberFace,
  PersonRef,
  Priority,
  Progress,
  ProjectHeader,
  ProjectRole,
  StatusCategory,
  StatusInfo,
} from "./common.js";

/** People (and as many agents) a project row's member stack lists at most. */
export const PROJECT_FACES_PER_KIND = 5;
/** The most cards `project.board` returns. */
export const BOARD_MAX_CARDS = 500;
/** The largest `project.items` page. */
export const ITEMS_MAX_PAGE_SIZE = 100;

/** `projects.list`: the projects the viewer is a member of. */
export type ProjectsListParams = Record<string, never>;
export interface ProjectsListResult {
  projects: ProjectRow[];
  /** The viewer may create projects (org members and up; not org guests). */
  canCreate: boolean;
  /** Some projects were left out (size budget). */
  truncated?: boolean;
}
export interface ProjectRow {
  id: string;
  key: string;
  name: string;
  description: string;
  archived: boolean;
  role: ProjectRole;
  owner: PersonRef;
  /** Items not in a done / canceled status. */
  openItems: number;
  /** Open items whose due date has passed (`due_date < CURRENT_DATE`). */
  overdueItems: number;
  /** All the project's items (see {@link Progress}). */
  progress: Progress;
  /** Open items per item type: every type of the project, in type order (counts may be 0). */
  openByType: TypeCount[];
  /**
   * Open decisions of the project's items that wait on the viewer: gate requests they confirm and
   * questions addressed to them.
   */
  awaitingMe: number;
  /**
   * The member stack: up to {@link PROJECT_FACES_PER_KIND} people (the owner first, then by join
   * order), then up to as many agents (agents executing open items first, then members' default
   * agents). `memberCount` has the full numbers.
   */
  members: MemberFace[];
  memberCount: { people: number; agents: number };
  /** The latest activity in the project (an item change or history entry; else its creation). */
  updatedAt: string;
}
/** Items of one item type. */
export interface TypeCount {
  type: string;
  name: LocalText;
  count: number;
}

/** Filters the board and the table share; all optional, combined with AND. */
export interface ItemFilter {
  /** Matches the title or the key (case-insensitive substring). */
  q?: string;
  /** An account id, or "me". */
  responsible?: string;
  agent?: string;
  label?: string;
  priority?: Priority;
}

/** Column keys of the all-types category board, in display order. */
export type CategoryColumnKey = "open" | "in_progress" | "review" | "closed";

/** `project.board`: all types by status category when `type` is omitted, or one type's workflow. */
export interface ProjectBoardParams {
  /** The project key. */
  project: string;
  /** The item type; omitted shows every type grouped by status category. */
  type?: string;
  filter?: ItemFilter;
}
export interface ProjectBoardResult {
  project: ProjectHeader;
  types: ItemTypeInfo[];
  /** The item type shown, or null on the all-types category board. */
  type: string | null;
  columns: BoardColumn[];
  /**
   * Each item type's workflow in board order, keyed by type key. Used by the client to resolve
   * drops on the all-types category board.
   */
  workflows: Record<string, StatusInfo[]>;
  /** At most {@link BOARD_MAX_CARDS}: open items first, then the newest closed ones. */
  cards: BoardCard[];
  /** More items matched than the board shows (use the table). */
  truncated: boolean;
  /** The viewer may create and move items (owner or member, and the project is not archived). */
  canEdit: boolean;
  /**
   * Items matching the filter per item type key (every type, for the type scope); not capped by
   * {@link BOARD_MAX_CARDS}.
   */
  typeCounts: Record<string, number>;
}
export interface BoardColumn extends StatusInfo {
  /**
   * The column has a gate: dropping a card here asks its confirmer instead of moving it, unless
   * the viewer is the confirmer (then the drop moves it). Show a lock. Always false on the
   * all-types category board (whether a move is gated depends on the card).
   */
  locked: boolean;
  /**
   * Status categories gathered into this column on the all-types category board (`type === null`),
   * in drop-resolution priority order. Omitted on a single-type board.
   */
  categories?: StatusCategory[];
}
export interface BoardCard {
  id: string;
  key: string;
  /** The item type key. */
  type: string;
  title: string;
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
  /** The executing agent has a run going (`agentState` is `working`, see {@link AgentState}). */
  running: boolean;
  parentKey: string | null;
  /** Open decisions of the item (questions and gate requests). */
  openDecisions: number;
  /** The status an open gate request waits to move it to, if any. */
  pendingGate: string | null;
  /** One of the item's open decisions waits on the viewer (a gate to confirm, a question). */
  awaitingMe: boolean;
  updatedAt: string;
}

/** `project.items`: the table view, paged. */
export interface ProjectItemsParams {
  project: string;
  /** 1-based. */
  page?: number;
  /** At most {@link ITEMS_MAX_PAGE_SIZE}; default 50. */
  pageSize?: number;
  sort?: { field: ItemSortField; dir: "asc" | "desc" };
  filter?: ItemFilter & { type?: string; status?: string; open?: boolean };
}
export type ItemSortField = "key" | "title" | "status" | "priority" | "due" | "updated" | "created";
export interface ProjectItemsResult {
  project: ProjectHeader;
  types: ItemTypeInfo[];
  rows: ItemRow[];
  total: number;
  page: number;
  pageSize: number;
  canEdit: boolean;
  /** The page holds fewer rows than `pageSize` because of the size budget. */
  truncated?: boolean;
}
export interface ItemRow {
  id: string;
  key: string;
  type: string;
  title: string;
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
  /** The executing agent has a run going (`agentState` is `working`, see {@link AgentState}). */
  running: boolean;
  /** One of the item's open decisions waits on the viewer. */
  awaitingMe: boolean;
  updatedAt: string;
  createdAt: string;
}

/** `project.settings`: members, types and workflows. */
export interface ProjectSettingsParams {
  project: string;
}
export interface ProjectSettingsResult {
  project: ProjectHeader;
  members: MemberRow[];
  types: TypeSettings[];
  /** The viewer is a project owner (may change everything). */
  canEdit: boolean;
  /** Some members were left out (size budget). */
  truncated?: boolean;
}
export interface MemberRow {
  person: PersonRef;
  role: ProjectRole;
  functionLabel: string | null;
  defaultAgent: AgentRef | null;
  /** The viewer may change this member's default agent (an owner, or the member themselves). */
  canSetAgent: boolean;
}
export interface TypeSettings extends ItemTypeInfo {
  statuses: StatusInfo[];
}

/** `people.search`: people to pick. */
export interface PeopleSearchParams {
  query: string;
  /**
   * With a project key: only its owners and members (who may be responsible for items). Without:
   * any active member of the org (to add to a project).
   */
  project?: string;
  /** Default 20, at most 50. */
  limit?: number;
}
export interface PeopleSearchResult {
  people: PersonRef[];
}

/** `agents.usable`: the agents a (prospective) responsible person may use. */
export interface AgentsUsableParams {
  project: string;
  accountId: string;
}
export interface AgentsUsableResult {
  agents: AgentRef[];
}
