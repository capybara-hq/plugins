import {
  type InputRequired,
  type ToolCallContext,
  ToolError,
  type ToolResult,
} from "@capybara-hq/plugin-sdk";
import { validateAssignee } from "../../domain/assignment.js";
import { CollabError } from "../../domain/errors.js";
import type { MoveOptions } from "../../domain/items.js";
import type { Item, Project } from "../../store/types.js";
import { namesOf, personOf, resolvePerson, type ToolDeps, usableAgents } from "../common.js";
import { personLabel, result } from "../format.js";

/** Who an assignment goes to; `dropped` is a default agent the person can no longer use. */
export interface Target {
  accountId: string;
  agentId: string | null;
  dropped?: string;
}

/** The state an assignment confirmation keeps until the person answers. */
interface ConfirmState {
  confirm: "assign";
  target: Target;
}

interface DefaultHandoff {
  itemId: string | null;
  status: string;
  target: Target;
}

interface DefaultConfirmation {
  confirm: "default_assign";
  pending: DefaultHandoff;
  approved: DefaultHandoff[];
}

/** Stops and rolls back the write before asking about an unreviewed default assignment. */
export class DefaultAssignmentNeedsConfirmation extends Error {
  constructor(
    readonly handoff: DefaultHandoff,
    readonly statusName: string,
    readonly item: Item | undefined,
  ) {
    super("Default assignment needs confirmation");
  }
}

/**
 * Resolves `responsible` and `agent` into a target: the person must be a writing member, the
 * agent one they may use (`ctx.agents.usableBy`). Without `agent`, the member's default agent in
 * the project, dropped (with a note) when they can no longer use it.
 */
export async function resolveTarget(
  deps: ToolDeps,
  orgId: string,
  project: Project,
  person: string,
  responsible: string,
  agent: unknown,
): Promise<Target> {
  const accountId = await resolvePerson(deps, orgId, project.id, person, responsible);
  await validateAssignee(deps.db, orgId, project.id, accountId);
  if (agent === null) return { accountId, agentId: null };
  const usable = await usableAgents(deps.ctx, orgId, accountId);
  if (typeof agent === "string" && agent.trim() !== "") {
    if (!usable.has(agent)) {
      const names = await namesOf(deps, orgId, [accountId]);
      const list = [...usable].map(([id, name]) => `${id} (${name})`).join(", ");
      throw new CollabError(
        "invalid_assignee",
        `${personLabel(names, accountId)} cannot use agent "${agent}". Agents they may use: ${list || "none"}; pass one of them or null.`,
      );
    }
    return { accountId, agentId: agent };
  }
  const member = await deps.db
    .selectFrom("project_members")
    .select("default_agent_id")
    .where("org_id", "=", orgId)
    .where("project_id", "=", project.id)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  const fallback = member?.default_agent_id ?? null;
  if (fallback && usable.has(fallback)) return { accountId, agentId: fallback };
  return fallback ? { accountId, agentId: null, dropped: fallback } : { accountId, agentId: null };
}

/** Before a resumed assignment runs: the agent must still be one the person may use. */
export async function recheckAgent(deps: ToolDeps, orgId: string, target: Target): Promise<void> {
  if (!target.agentId) return;
  const usable = await usableAgents(deps.ctx, orgId, target.accountId);
  if (!usable.has(target.agentId)) {
    throw new CollabError(
      "invalid_assignee",
      `The responsible person can no longer use agent "${target.agentId}".`,
    );
  }
}

/** "Zhang and their agent Engineer agent" / "Zhang without an agent". */
export async function targetPhrase(deps: ToolDeps, orgId: string, target: Target): Promise<string> {
  const names = await namesOf(deps, orgId, [target.accountId]);
  const who = names.get(target.accountId) ?? target.accountId;
  if (!target.agentId) return `${who} without an agent`;
  const agents = await usableAgents(deps.ctx, orgId, target.accountId);
  return `${who} and their agent ${agents.get(target.agentId) ?? target.agentId}`;
}

/** Asks the conversation's person to confirm handing work to someone else. */
export function confirmForm(
  question: string,
  target: Target,
  state: ConfirmState | DefaultConfirmation = { confirm: "assign", target },
): InputRequired {
  return {
    kind: "input_required",
    form: {
      title: { zh: "确认指派", en: "Confirm assignment" },
      body: question,
      fields: [
        {
          key: "confirm",
          label: { zh: "指派给他人", en: "Assign to someone else" },
          schema: { type: "boolean" },
          required: true,
          choices: [
            { value: true, label: { zh: "指派", en: "Assign" } },
            { value: false, label: { zh: "取消", en: "Cancel" } },
          ],
        },
      ],
    },
    state,
  };
}

/** The confirmed target of a resumed call; null when the person declined. */
export function resumed(call: ToolCallContext): Target | null {
  const resume = call.resume;
  if (!resume) throw new Error("not resumed");
  const state = resume.state as ConfirmState | null;
  if (state?.confirm !== "assign") {
    throw new ToolError(
      "The confirmation state is missing. Call the tool again to ask the user once more.",
    );
  }
  if (resume.answer === null) {
    throw new ToolError(
      "The user did not answer the assignment question. Ask the user whether to assign it, then call the tool again.",
    );
  }
  return resume.answer.confirm === true ? state.target : null;
}

/** Resolves an explicit assignment, asking the conversation's person to confirm handing off to someone else. */
export async function resolveConfirmedTarget(
  deps: ToolDeps,
  call: ToolCallContext,
  project: Project,
  person: string,
  getResponsible: () => string,
  agent: unknown,
  question: (phrase: string) => string,
  declined: string,
): Promise<{ target: Target } | { response: InputRequired | ToolResult }> {
  if (call.resume) {
    const target = resumed(call);
    if (!target) {
      return { response: { ...result(declined), isError: true } };
    }
    await recheckAgent(deps, call.orgId, target);
    return { target };
  }
  const target = await resolveTarget(deps, call.orgId, project, person, getResponsible(), agent);
  if (target.accountId !== person) {
    const phrase = await targetPhrase(deps, call.orgId, target);
    return { response: confirmForm(question(phrase), target) };
  }
  return { target };
}

function sameHandoff(a: DefaultHandoff, b: DefaultHandoff): boolean {
  return a.itemId === b.itemId && a.status === b.status;
}

function isApprovedHandoff(
  approved: DefaultHandoff[],
  itemId: string | null,
  statusKey: string,
  target: { accountId: string; agentId: string | null },
): boolean {
  return approved.some(
    (entry) =>
      entry.itemId === itemId &&
      entry.status === statusKey &&
      entry.target.accountId === target.accountId &&
      entry.target.agentId === target.agentId,
  );
}

/** Checks the actual assignment in the mutation, including any parent auto-move. */
export async function reviewDefaultAssignments<T>(
  deps: ToolDeps,
  call: ToolCallContext,
  describe: (phrase: string, pending: DefaultAssignmentNeedsConfirmation) => string,
  declined: string,
  write: (check: NonNullable<MoveOptions["checkDefaultAssignment"]>) => Promise<T>,
): Promise<{ value: T } | { response: InputRequired | ReturnType<typeof result> }> {
  const approved: DefaultHandoff[] = [];
  if (call.resume) {
    const state = call.resume.state as DefaultConfirmation | null;
    if (state?.confirm !== "default_assign") {
      throw new ToolError("The assignment confirmation is missing. Call the tool again to ask.");
    }
    if (call.resume.answer?.confirm !== true) {
      return { response: { ...result(declined), isError: true } };
    }
    // The kernel resumes the answered form. Keep only its approval for this handoff.
    approved.push(
      ...state.approved.filter((entry) => !sameHandoff(entry, state.pending)),
      state.pending,
    );
  }
  const person = personOf(call);
  try {
    const value = await write((target, status, item) => {
      if (!target || target.accountId === person) return;
      const itemId = item?.id ?? null;
      if (isApprovedHandoff(approved, itemId, status.key, target)) return;
      throw new DefaultAssignmentNeedsConfirmation(
        {
          itemId,
          status: status.key,
          target: { accountId: target.accountId, agentId: target.agentId },
        },
        status.name_en,
        item,
      );
    });
    return { value };
  } catch (error) {
    if (!(error instanceof DefaultAssignmentNeedsConfirmation)) throw error;
    const { handoff } = error;
    const phrase = await targetPhrase(deps, call.orgId, handoff.target);
    return {
      response: confirmForm(describe(phrase, error), handoff.target, {
        confirm: "default_assign",
        pending: handoff,
        approved: approved.filter((entry) => !sameHandoff(entry, handoff)),
      }),
    };
  }
}

export function droppedNote(t: Target): string {
  return t.dropped
    ? ` The member's default agent ${t.dropped} was left out: they can no longer use it.`
    : "";
}
