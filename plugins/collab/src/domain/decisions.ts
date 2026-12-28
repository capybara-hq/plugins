import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { type CollabDb, mutate } from "../store/db.js";
import type { Actor, Decision, Item } from "../store/types.js";
import { isArchived, requireRole } from "./access.js";
import { assignmentDiffers, resolveDefaultAssignment } from "./assignment.js";
import {
  cancelWithReport,
  closeDecision,
  currentAddressee,
  type DecisionHooks,
  GATE_APPROVE,
  gateAssignmentMatches,
  reportToAsker,
  requireHooks,
} from "./decision-state.js";
import { CollabError } from "./errors.js";
import { actorJson, addActivity, isAgent, loadProject } from "./internal.js";
import { type AdditionGuard, type MoveOptions, transitionIn } from "./items.js";
import { checkTransition, statusesForType } from "./workflow.js";

/** One answer a decision offers. */
export interface DecisionOption {
  id: string;
  label: string;
}

export interface AskDecisionInput {
  itemId: string;
  question: string;
  /** None: the answer is free text. */
  options: DecisionOption[];
  recommendation?: { optionId: string; why: string } | undefined;
  blocking: boolean;
  /** Who must answer; default the item's responsible person (the project owner when none). */
  addressee?: string | undefined;
  /** Hours until the addressee is reminded (and a day later the project owner told). */
  deadlineHours?: number | undefined;
}

export interface AskDecisionOptions {
  /** The decision's id, chosen by the caller so it can queue the decision's jobs first. */
  id?: string;
  /** Runs on the locked item before the insert (e.g. the asking agent still works on it). */
  guard?: AdditionGuard;
  /** The decision's notify and expiry jobs (required: a new decision always owes them). */
  decisions?: DecisionHooks;
}

export interface DecisionAnswer {
  optionId?: string | undefined;
  text?: string | undefined;
}

/**
 * How an answer ended: `answered`; `closed` when the decision was no longer open (an earlier
 * click won, or it was canceled or expired: see `decision.state`); `superseded` when the item
 * moved past the gate since it was requested (the gate is canceled, nothing moves);
 * `disallowed` when an approved gate's move is no longer in the workflow (canceled likewise);
 * `assignment_changed` when the gate no longer describes the assignment (canceled likewise);
 * `archived` when the project was archived (the decision is canceled: archived is read-only).
 */
export type AnswerOutcome =
  | "answered"
  | "closed"
  | "superseded"
  | "disallowed"
  | "assignment_changed"
  | "archived";

export interface AnswerResult {
  decision: Decision;
  item: Item;
  outcome: AnswerOutcome;
}

/** Input caps (longer input is refused with `invalid_input`). */
const MAX_QUESTION_CHARS = 2000;
const MAX_OPTIONS = 10;
const MAX_OPTION_LABEL_CHARS = 100;
const MAX_WHY_CHARS = 1000;
const MAX_ANSWER_CHARS = 2000;
const MAX_DEADLINE_HOURS = 24 * 30;
/** Open questions one asker (person, or person and agent) may have on one item. */
const MAX_OPEN_QUESTIONS = 5;
/** A decision still open this long after it was asked expires. */
export const DECISION_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * An option id: short, stable, and an inbox action id (`INBOX_ID_RE`: starts with a letter or
 * digit), since the inbox buttons carry it as theirs.
 */
const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export { GATE_APPROVE, GATE_REJECT } from "./decision-state.js";

function checkOptions(options: DecisionOption[]): DecisionOption[] {
  if (options.length > MAX_OPTIONS) {
    throw new CollabError("invalid_input", `Offer at most ${MAX_OPTIONS} options.`);
  }
  const seen = new Set<string>();
  return options.map((o) => {
    const label = String(o.label ?? "").trim();
    if (!OPTION_ID.test(String(o.id)) || seen.has(o.id)) {
      throw new CollabError(
        "invalid_input",
        "Each option needs a unique id that starts with a letter or digit, followed by letters, digits, _ or - (at most 32 characters).",
      );
    }
    if (!label || label.length > MAX_OPTION_LABEL_CHARS) {
      throw new CollabError(
        "invalid_input",
        `Each option needs a label of at most ${MAX_OPTION_LABEL_CHARS} characters.`,
      );
    }
    seen.add(o.id);
    return { id: o.id, label };
  });
}

/** An active (non-guest) member of the project, else `invalid_assignee`. */
async function checkAddressee(
  tx: CollabDb,
  orgId: string,
  projectId: string,
  accountId: string,
): Promise<void> {
  const member = await tx
    .selectFrom("project_members")
    .select("account_id")
    .where("org_id", "=", orgId)
    .where("project_id", "=", projectId)
    .where("account_id", "=", accountId)
    .where("role", "!=", "guest")
    .executeTakeFirst();
  if (!member) {
    throw new CollabError(
      "invalid_assignee",
      "A decision is addressed to an owner or member of the item's project.",
    );
  }
}

/** The item locked `FOR NO KEY UPDATE` (reads go on; an assignment or move waits), or `not_found`. */
async function lockItem(tx: CollabDb, orgId: string, itemId: string): Promise<Item> {
  const item = await tx
    .selectFrom("items")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", itemId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!item) throw new CollabError("not_found", "Item not found.");
  return item;
}

/**
 * Asks a person a question about an item (a decision of kind `question`). The item is locked
 * like an addition and keeps its version. The same open question from the same asker to the
 * same person is returned instead of asked again; an asker has at most
 * {@link MAX_OPEN_QUESTIONS} open questions on an item. The deadline jobs are the caller's.
 */
export async function askDecision(
  db: CollabDb,
  orgId: string,
  actor: Actor,
  input: AskDecisionInput,
  opts: AskDecisionOptions = {},
): Promise<Decision> {
  const question = input.question.trim();
  if (!question || question.length > MAX_QUESTION_CHARS) {
    throw new CollabError(
      "invalid_input",
      `The question must not be empty and at most ${MAX_QUESTION_CHARS} characters.`,
    );
  }
  const options = checkOptions(input.options);
  const rec = input.recommendation;
  if (rec) {
    if (!options.some((o) => o.id === rec.optionId)) {
      throw new CollabError("invalid_input", "The recommendation must name one of the options.");
    }
    if (rec.why.length > MAX_WHY_CHARS) {
      throw new CollabError(
        "invalid_input",
        `The recommendation's reason must be at most ${MAX_WHY_CHARS} characters.`,
      );
    }
  }
  const hours = input.deadlineHours;
  if (
    hours !== undefined &&
    (!Number.isFinite(hours) || hours <= 0 || hours > MAX_DEADLINE_HOURS)
  ) {
    throw new CollabError(
      "invalid_input",
      `The deadline is a number of hours above 0 and at most ${MAX_DEADLINE_HOURS}.`,
    );
  }
  return mutate(db, async (tx) => {
    const item = await lockItem(tx, orgId, input.itemId);
    await requireRole(tx, orgId, actor.accountId, item.project_id, "write");
    if (opts.guard) await opts.guard(tx, item);
    const project = await loadProject(tx, orgId, item.project_id);
    const addressee = input.addressee ?? item.responsible_account_id ?? project.owner_account_id;
    await checkAddressee(tx, orgId, project.id, addressee);
    // The item lock serializes asks on the item, so the count and the duplicate check hold.
    const mine = await tx
      .selectFrom("decisions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("item_id", "=", item.id)
      .where("kind", "=", "question")
      .where("state", "=", "open")
      .where(sql<string>`asker->>'accountId'`, "=", actor.accountId)
      .where(sql<string>`coalesce(asker->>'agentId', '')`, "=", isAgent(actor) ? actor.agentId : "")
      .execute();
    const same = mine.find((d) => d.question === question && d.addressee_account_id === addressee);
    if (same) return same;
    if (mine.length >= MAX_OPEN_QUESTIONS) {
      throw new CollabError(
        "invalid_input",
        `You already have ${MAX_OPEN_QUESTIONS} open questions on this item. Wait for answers (decision_list) before asking more.`,
      );
    }
    const id = opts.id ?? randomUUID();
    const decision = await tx
      .insertInto("decisions")
      .values({
        id,
        org_id: orgId,
        item_id: item.id,
        kind: "question",
        asker: actorJson(actor),
        addressee_account_id: addressee,
        addressees: [addressee],
        question,
        options: JSON.stringify(options),
        recommendation: rec ? JSON.stringify({ optionId: rec.optionId, why: rec.why }) : null,
        blocking: input.blocking,
        deadline_at:
          hours === undefined ? null : sql<Date>`now() + make_interval(secs => ${hours * 3600})`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await requireHooks(opts.decisions, "asking a decision").created(tx, decision, item, project);
    await addActivity(tx, orgId, item.id, actor, "decision_asked", {
      decisionId: decision.id,
      addressee,
      blocking: input.blocking,
    });
    return decision;
  });
}

/** Who may answer a decision now (see `currentAddressee`). */
export async function answerersOf(
  db: CollabDb,
  orgId: string,
  decision: Decision,
  item: Item,
): Promise<string[]> {
  const project = await loadProject(db, orgId, item.project_id);
  return (await currentAddressee(db, orgId, project, item, decision)).answerers;
}

/** The answer as one line for the event summary and the activity. */
function answerText(decision: Decision, answer: DecisionAnswer): string {
  const options = decision.options as DecisionOption[];
  const chosen = options.find((o) => o.id === answer.optionId);
  const parts = [`Question: "${decision.question}"`];
  if (chosen) parts.push(`Answer: "${chosen.label}" (${chosen.id}).`);
  if (answer.text) parts.push(`${chosen ? "Note" : "Answer"}: ${answer.text}`);
  return parts.join(" ");
}

/** The gate itself failed its final check, so its cancellation must survive the move rollback. */
class GateAssignmentChanged extends Error {
  constructor(readonly itemId: string) {
    super("The assignment reviewed by the gate changed");
  }
}

function isApprovedGateMove(
  decision: Decision,
  item: Item,
  optionId: string | undefined,
): decision is Decision & { gate_target: string } {
  return (
    decision.kind === "gate" &&
    optionId === GATE_APPROVE &&
    decision.gate_target !== null &&
    decision.gate_target !== "" &&
    item.status_key !== decision.gate_target
  );
}

function isSupersededGate(decision: Decision, item: Item): boolean {
  return (
    decision.kind === "gate" &&
    decision.gate_from !== null &&
    item.status_key !== decision.gate_from &&
    item.status_key !== decision.gate_target
  );
}

function validateAnswerChoice(
  options: readonly DecisionOption[],
  optionId: string | undefined,
  text: string | undefined,
): void {
  if (optionId !== undefined && !options.some((o) => o.id === optionId)) {
    throw new CollabError("invalid_input", "Pick one of the decision's options.");
  }
  if (options.length > 0 && optionId === undefined) {
    throw new CollabError("invalid_input", "Pick one of the decision's options.");
  }
  if (options.length === 0 && !text) {
    throw new CollabError("invalid_input", "Write an answer.");
  }
}

async function checkGateBeforeAnswer(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  current: Decision,
  item: Item,
  optionId: string | undefined,
  opts: MoveOptions,
): Promise<AnswerResult | null> {
  if (!isApprovedGateMove(current, item, optionId)) return null;
  // The workflow may have changed since the request: a move it no longer allows cancels the
  // gate instead of failing every later answer.
  const statuses = await statusesForType(tx, orgId, item.project_id, item.type);
  let status: ReturnType<typeof checkTransition>;
  try {
    status = checkTransition(statuses, item.status_key, current.gate_target);
  } catch (error) {
    if (!(error instanceof CollabError) || error.code !== "invalid_transition") throw error;
    await cancelWithReport(tx, orgId, actor, current, item, "disallowed", opts.decisions);
    return { decision: { ...current, state: "canceled" }, item, outcome: "disallowed" };
  }
  const target = await resolveDefaultAssignment(
    tx,
    orgId,
    item.project_id,
    status,
    opts.agentAllowed,
  );
  if (!gateAssignmentMatches(current, target && assignmentDiffers(item, target) ? target : null)) {
    await cancelWithReport(tx, orgId, actor, current, item, "assignment_changed", opts.decisions);
    return { decision: { ...current, state: "canceled" }, item, outcome: "assignment_changed" };
  }
  return null;
}

async function applyApprovedGateMove(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  personAccountId: string,
  decision: Decision & { gate_target: string },
  item: Item,
  opts: MoveOptions,
): Promise<Item> {
  const moved = await transitionIn(tx, orgId, actor, item.id, item.version, decision.gate_target, {
    ...opts,
    // Recheck the actual write, including any automatic move of another item.
    checkDefaultAssignment(target, status, moving) {
      const confirmed = moving?.id === item.id && status.key === decision.gate_target;
      if (confirmed && !gateAssignmentMatches(decision, target)) {
        throw new GateAssignmentChanged(item.id);
      }
      if (!confirmed && target && target.accountId !== personAccountId) {
        throw new CollabError(
          "assignment_changed",
          "This move would also hand off another item. Review that assignment separately.",
        );
      }
      opts.checkDefaultAssignment?.(target, status, moving);
    },
  });
  return "item" in moved ? moved.item : item;
}

async function cancelGateAfterRollback(
  db: CollabDb,
  orgId: string,
  personAccountId: string,
  decisionId: string,
  itemId: string,
  hooks: DecisionHooks | undefined,
): Promise<AnswerResult> {
  // The approval and move have rolled back. Close only the exact gate whose check failed.
  return mutate<AnswerResult>(db, async (tx) => {
    const item = await lockItem(tx, orgId, itemId);
    const current = await tx
      .selectFrom("decisions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", decisionId)
      .executeTakeFirstOrThrow();
    if (current.state !== "open") return { decision: current, item, outcome: "closed" };
    await cancelWithReport(
      tx,
      orgId,
      { accountId: personAccountId },
      current,
      item,
      "assignment_changed",
      hooks,
    );
    return { decision: { ...current, state: "canceled" }, item, outcome: "assignment_changed" };
  });
}

async function answerDecisionInTx(
  tx: CollabDb,
  orgId: string,
  personAccountId: string,
  decisionId: string,
  answer: DecisionAnswer,
  text: string | undefined,
  opts: MoveOptions,
): Promise<AnswerResult> {
  const found = await tx
    .selectFrom("decisions")
    .select("item_id")
    .where("org_id", "=", orgId)
    .where("id", "=", decisionId)
    .executeTakeFirst();
  if (!found) throw new CollabError("not_found", "Decision not found.");
  const item = await lockItem(tx, orgId, found.item_id);
  const current = await tx
    .selectFrom("decisions")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", decisionId)
    .executeTakeFirstOrThrow();
  await requireRole(tx, orgId, personAccountId, item.project_id, "read");
  if (current.state !== "open") return { decision: current, item, outcome: "closed" };
  const actor: Actor = { accountId: personAccountId };
  const answerers = await answerersOf(tx, orgId, current, item);
  if (!answerers.includes(personAccountId)) {
    throw new CollabError(
      "forbidden",
      current.kind === "gate"
        ? "Only the gate's confirmer can answer it."
        : "Only the person the decision is addressed to can answer it.",
    );
  }
  // Only a permitted answerer (or a move) closes a gate the item moved past.
  if (isSupersededGate(current, item)) {
    await closeDecision(tx, orgId, actor, current, "canceled", "superseded", opts.decisions);
    return { decision: { ...current, state: "canceled" }, item, outcome: "superseded" };
  }
  if (await isArchived(tx, orgId, item.project_id)) {
    await cancelWithReport(tx, orgId, actor, current, item, "archived", opts.decisions);
    return { decision: { ...current, state: "canceled" }, item, outcome: "archived" };
  }
  const gateCanceled = await checkGateBeforeAnswer(
    tx,
    orgId,
    actor,
    current,
    item,
    answer.optionId,
    opts,
  );
  if (gateCanceled) return gateCanceled;

  validateAnswerChoice(current.options as DecisionOption[], answer.optionId, text);
  const hooks = requireHooks(opts.decisions, "answering a decision");
  const decision = await tx
    .updateTable("decisions")
    .set({
      state: "answered",
      answer: JSON.stringify({
        ...(answer.optionId !== undefined ? { optionId: answer.optionId } : {}),
        ...(text ? { text } : {}),
        accountId: personAccountId,
      }),
      answered_at: sql`now()`,
    })
    .where("org_id", "=", orgId)
    .where("id", "=", decisionId)
    .where("answered_at", "is", null)
    .where("state", "=", "open")
    .returningAll()
    .executeTakeFirst();
  if (!decision) return { decision: current, item, outcome: "closed" };

  const after = isApprovedGateMove(decision, item, answer.optionId)
    ? await applyApprovedGateMove(tx, orgId, actor, personAccountId, decision, item, opts)
    : item;
  await hooks.closed(tx, decision);
  await addActivity(tx, orgId, item.id, actor, "decision_answered", {
    decisionId,
    ...(answer.optionId !== undefined ? { optionId: answer.optionId } : {}),
  });
  await reportToAsker(
    tx,
    orgId,
    actor,
    decision,
    after,
    answerText(decision, { optionId: answer.optionId, text }),
    true,
  );
  return { decision, item: after, outcome: "answered" };
}

/**
 * A person answers a decision (the UI action path; there is no answer tool, an agent never
 * answers). Only the addressee (a question; the project owner once the addressee left) or a
 * confirmer (a gate) may. The item is locked first; a gate the item moved past since it was
 * requested is canceled instead (`superseded`). The decision is marked answered by a conditional
 * update, so a second click changes nothing; an approved gate then moves the item, with the
 * confirmer as the actor, in the same transaction.
 */
export async function answerDecision(
  db: CollabDb,
  orgId: string,
  personAccountId: string,
  decisionId: string,
  answer: DecisionAnswer,
  opts: MoveOptions = {},
): Promise<AnswerResult> {
  const text = answer.text?.trim() || undefined;
  if (text && text.length > MAX_ANSWER_CHARS) {
    throw new CollabError(
      "invalid_input",
      `The answer must be at most ${MAX_ANSWER_CHARS} characters.`,
    );
  }
  try {
    return await mutate<AnswerResult>(db, (tx) =>
      answerDecisionInTx(tx, orgId, personAccountId, decisionId, answer, text, opts),
    );
  } catch (error: unknown) {
    if (!(error instanceof GateAssignmentChanged)) throw error;
    return cancelGateAfterRollback(
      db,
      orgId,
      personAccountId,
      decisionId,
      error.itemId,
      opts.decisions,
    );
  }
}

/**
 * Cancels every open decision of a project being archived (archived is read-only: no answers,
 * reminders or escalations), resolving their inbox items and telling the askers. Items are
 * locked in id order first.
 */
export async function cancelOpenDecisionsOfProject(
  tx: CollabDb,
  orgId: string,
  actor: Actor,
  projectId: string,
  hooks: DecisionHooks,
): Promise<number> {
  const open = await tx
    .selectFrom("decisions as d")
    .innerJoin("items as i", (j) =>
      j.onRef("i.id", "=", "d.item_id").onRef("i.org_id", "=", "d.org_id"),
    )
    .selectAll("d")
    .where("d.org_id", "=", orgId)
    .where("i.project_id", "=", projectId)
    .where("d.state", "=", "open")
    .orderBy("d.item_id")
    .orderBy("d.id")
    .execute();
  let canceled = 0;
  for (const decision of open) {
    const item = await lockItem(tx, orgId, decision.item_id);
    if (await cancelWithReport(tx, orgId, actor, decision, item, "archived", hooks)) canceled++;
  }
  return canceled;
}

/** What the asker is told when a decision expires, by kind. */
async function expiryText(
  tx: CollabDb,
  orgId: string,
  projectKey: string,
  item: Item,
  decision: Decision,
): Promise<string> {
  if (decision.kind !== "gate") {
    return `Question: "${decision.question}" expired unanswered after 30 days.`;
  }
  const statuses = await statusesForType(tx, orgId, item.project_id, item.type);
  const target = statuses.find((s) => s.key === decision.gate_target);
  const name = target ? target.name_en : (decision.gate_target ?? "?");
  return `The confirmation request to move ${projectKey}-${item.number} to "${name}" expired unanswered after 30 days. Request the move again if it is still needed.`;
}

/**
 * Expires a decision still open {@link DECISION_EXPIRY_MS} after it was asked (its expiry job).
 * The asking pair, if it still holds the item, gets an `item.updated` saying so. Returns the
 * decision when it expired now, null when there was nothing to do.
 */
export async function expireDecision(
  db: CollabDb,
  orgId: string,
  decisionId: string,
  hooks: DecisionHooks,
): Promise<Decision | null> {
  return mutate(db, async (tx) => {
    const found = await tx
      .selectFrom("decisions")
      .select(["item_id", "state"])
      .where("org_id", "=", orgId)
      .where("id", "=", decisionId)
      .executeTakeFirst();
    if (found?.state !== "open") return null;
    const item = await lockItem(tx, orgId, found.item_id);
    const decision = await tx
      .selectFrom("decisions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", decisionId)
      .where("state", "=", "open")
      .where("created_at", "<=", sql<Date>`now() - interval '30 days' + interval '1 minute'`)
      .executeTakeFirst();
    if (!decision) return null;
    const project = await loadProject(tx, orgId, item.project_id);
    // The owner stands for the plugin as the actor of an expiry.
    const actor: Actor = { accountId: project.owner_account_id };
    if (!(await closeDecision(tx, orgId, actor, decision, "expired", "unanswered", hooks))) {
      return null;
    }
    await reportToAsker(
      tx,
      orgId,
      actor,
      decision,
      item,
      await expiryText(tx, orgId, project.key, item, decision),
      false,
    );
    return { ...decision, state: "expired" };
  });
}
