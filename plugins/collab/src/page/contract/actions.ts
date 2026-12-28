import type { DefaultAssignmentRule, GateRule, Priority, ProjectRole } from "./common.js";

// ---------------------------------------------------------------------------------------------
// Actions (`useAction()(actionId, { payload })`). The projects page, item-panel and
// item-properties all accept every action below.
// ---------------------------------------------------------------------------------------------

/** `project.create`: the viewer becomes its owner. Navigate to `project=<key>` on success. */
export interface ProjectCreatePayload {
  /** 2–10 upper-case letters or digits, starting with a letter. */
  key: string;
  name: string;
  description?: string;
}

/** `item.create`. The agent must be one the responsible person may use. */
export interface ItemCreatePayload {
  projectId: string;
  type: string;
  title: string;
  description?: string;
  parentId?: string;
  /** Omitted: the first status's default assignment applies. */
  responsibleAccountId?: string;
  /** Needs `responsibleAccountId`. */
  agentId?: string;
  priority?: Priority;
  /** Calendar day `YYYY-MM-DD`, or null. */
  dueDate?: string | null;
  labels?: string[];
}

/** `item.update`: the item's own fields, optionally with a reassignment (never the status). */
export interface ItemUpdatePayload {
  itemId: string;
  version: number;
  title?: string;
  description?: string;
  priority?: Priority;
  /** Calendar day `YYYY-MM-DD`; null clears it. */
  dueDate?: string | null;
  labels?: string[];
  /** Null removes the parent. */
  parentId?: string | null;
  /**
   * Also reassign, like `item.assign`, after the field update and at the version it returned
   * (one action, no version arithmetic on the client). Omitted: the assignment stays.
   */
  responsibleAccountId?: string;
  /** Only with `responsibleAccountId`; null or omitted: no agent. Must be usable by that person. */
  agentId?: string | null;
}

/**
 * `item.move`: a drag to another column. Into a gated column: the confirmer's drop moves it;
 * anyone else's drop asks the confirmer (toast says so) and the item stays.
 */
export interface ItemMovePayload {
  itemId: string;
  version: number;
  /** The target status key. */
  to: string;
}

/** `item.assign`: the person clicking is the consent; no further confirm. */
export interface ItemAssignPayload {
  itemId: string;
  version: number;
  responsibleAccountId: string;
  /** Null: no agent. Must be one the responsible person may use. */
  agentId: string | null;
}

/** `item.comment`: Markdown. */
export interface ItemCommentPayload {
  itemId: string;
  body: string;
}

/** `gate.confirm`: approve or reject the gate request (confirmers only). */
export interface GateConfirmPayload {
  decisionId: string;
  approve: boolean;
}

/** `decision.answer`: an option, free text, or both (addressee only). */
export interface DecisionAnswerPayload {
  decisionId: string;
  optionId?: string;
  text?: string;
}

/** `inbox.answer` (also what inbox buttons send). */
export interface InboxAnswerPayload {
  decisionId: string;
  optionId: string;
}

/** `inbox.stop-agent`: take the agent off the item (responsible person or project owner). */
export interface StopAgentPayload {
  itemId: string;
  agentId: string;
}

/** One status's gate and default assignment in `settings.save`. */
export interface StatusSettingsPatch {
  type: string;
  key: string;
  /** Omitted: unchanged; null: no gate. */
  gate?: GateRule | null;
  /** Omitted: unchanged; null: no default assignment. */
  defaultAssignment?: DefaultAssignmentRule | null;
}

/** `settings.save` (project owners): the project's name, description, archive flag and gates. */
export interface SettingsSavePayload {
  projectId: string;
  name?: string;
  description?: string;
  archived?: boolean;
  statuses?: StatusSettingsPatch[];
}

/** `member.add` (project owners): an org member joins, or changes role. */
export interface MemberAddPayload {
  projectId: string;
  accountId: string;
  role: ProjectRole;
  functionLabel?: string | null;
}

/** `member.remove` (project owners): their open items go back to the project owner. */
export interface MemberRemovePayload {
  projectId: string;
  accountId: string;
}

/**
 * `member.function`: the function label (project owners) and the default agent (owners, or the
 * member for themselves; must be one the member may use). Omitted fields stay.
 */
export interface MemberFunctionPayload {
  projectId: string;
  accountId: string;
  functionLabel?: string | null;
  defaultAgentId?: string | null;
}

/** Every action's payload, by id. */
export interface ActionMap {
  "project.create": ProjectCreatePayload;
  "item.create": ItemCreatePayload;
  "item.update": ItemUpdatePayload;
  "item.move": ItemMovePayload;
  "item.assign": ItemAssignPayload;
  "item.comment": ItemCommentPayload;
  "item.watch": { itemId: string; watching: boolean };
  "gate.confirm": GateConfirmPayload;
  "decision.answer": DecisionAnswerPayload;
  "inbox.answer": InboxAnswerPayload;
  "inbox.stop-agent": StopAgentPayload;
  "settings.save": SettingsSavePayload;
  "member.add": MemberAddPayload;
  "member.remove": MemberRemovePayload;
  "member.function": MemberFunctionPayload;
}
export type ActionId = keyof ActionMap;
