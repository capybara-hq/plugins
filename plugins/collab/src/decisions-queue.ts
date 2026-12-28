import type { ExtensionContext, InboxAction } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { PROJECTS } from "./constants.js";
import { type DecisionHooks, readdressOpen } from "./domain/decision-state.js";
import {
  answerersOf,
  DECISION_EXPIRY_MS,
  type DecisionOption,
  expireDecision,
} from "./domain/decisions.js";
import { itemKey } from "./events/effects.js";
import { inboxEffectKey, stageInboxPost } from "./notices.js";
import { type CollabDb, collabDb, type EffectContext, effectsOf, mutate } from "./store/db.js";
import type { Decision, DecisionInboxPost, Item, Project } from "./store/types.js";

export const DECISIONS_QUEUE = "collab-decisions";
export const INBOX_ANSWER = "inbox.answer";
const ESCALATE_AFTER_MS = 24 * 60 * 60 * 1000;
const TITLE_CHARS = 200;
const BODY_CHARS = 2000;
const LABEL_CHARS = 40;
const MAX_BUTTONS = 3;

export type DecisionsCtx = EffectContext & Pick<ExtensionContext, "db" | "queue">;
export type DecisionStep = "remind" | "escalate" | "expire";

/** Existing delayed jobs retain their payload and job ID. */
export interface DecisionJob {
  orgId: string;
  decisionId: string;
  step: DecisionStep;
}

export interface AnswerPayload {
  decisionId: string;
  optionId: string;
}

export function registerDecisionQueue(ctx: DecisionsCtx): void {
  ctx.queue.define<DecisionJob>(DECISIONS_QUEUE, (job) => runDecisionJob(ctx, job));
}

async function stageTimer(db: CollabDb, data: DecisionJob, at: number): Promise<void> {
  const { ctx, tx } = effectsOf(db);
  await ctx.outbox.add(
    {
      kind: "queue",
      orgId: data.orgId,
      queue: DECISIONS_QUEUE,
      data,
      runAt: new Date(at).toISOString(),
    },
    { tx, idempotencyKey: `collab-decision-${data.step}-${data.decisionId}` },
  );
}

interface Loaded {
  decision: Decision;
  item: Item;
  project: Project;
}

type PostStep = DecisionInboxPost["step"];

function postKey(decision: Decision, step: PostStep): string {
  const base = step === "notify" ? decision.id : `${decision.id}-${step}`;
  return decision.address_gen === 0 || step === "escalate"
    ? base
    : `${base}-${decision.address_gen}`;
}

function hasPost(decision: Decision, accountId: string, step: PostStep): boolean {
  return decision.inbox_posts.some((p) => p.accountId === accountId && p.step === step);
}

async function stageDecisionPosts(tx: CollabDb, loaded: Loaded, step: PostStep): Promise<void> {
  const { ctx } = effectsOf(tx);
  const { decision, item, project } = loaded;
  const orgId = decision.org_id;
  const key = postKey(decision, step);
  const posts: Post[] = [];
  if (step === "escalate") {
    if (decision.inbox_escalated) return;
    const post = await escalation(ctx, loaded);
    if (post) posts.push(post);
  } else {
    for (const accountId of recipientsOf(decision)) {
      if (!hasPost(decision, accountId, step)) {
        posts.push(await addresseeItem(tx, orgId, loaded, step === "remind", accountId));
      }
    }
  }

  if (posts.length === 0) return;
  for (const post of posts) {
    await stageInboxPost(tx, {
      orgId,
      link: `/p/collab/${PROJECTS}?item=${itemKey(project.key, item.number)}`,
      dedupeKey: key,
      ...post,
    });
  }
  await tx
    .updateTable("decisions")
    .set({
      ...(step === "escalate" ? { inbox_escalated: true } : {}),
      inbox_posts: JSON.stringify([
        ...decision.inbox_posts,
        ...posts.map((post) => ({ accountId: post.accountId, postKey: key, step })),
      ]),
    })
    .where("org_id", "=", orgId)
    .where("id", "=", decision.id)
    .execute();
}

async function stageResolution(db: CollabDb, orgId: string, post: DecisionInboxPost) {
  if (!("postKey" in post)) return;
  const { ctx, tx } = effectsOf(db);
  await ctx.outbox.add(
    { kind: "inbox.resolve", orgId, accountId: post.accountId, postKey: post.postKey },
    { tx, idempotencyKey: inboxEffectKey(post.accountId, post.postKey) },
  );
}

function resolveLegacyAfterCommit(db: CollabDb, decision: Decision, ids: string[]) {
  if (ids.length === 0) return;
  const { ctx, afterCommit } = effectsOf(db);
  afterCommit.push(async () => {
    for (const itemId of new Set(ids)) {
      try {
        await ctx.inbox.resolve({ orgId: decision.org_id, itemId });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== "not_found") {
          ctx.log.warn("collab could not resolve a legacy decision inbox item", {
            orgId: decision.org_id,
            decisionId: decision.id,
            itemId,
            error,
          });
        }
      }
    }
  });
}

// capybara:allow-module-state read-only decision callbacks
export const decisionEffects: DecisionHooks = {
  created: async (tx, decision, item, project) => {
    await stageDecisionPosts(tx, { decision, item, project }, "notify");
    const expiry = new Date(decision.created_at).getTime() + DECISION_EXPIRY_MS;
    const timer = (step: DecisionStep, at: number) =>
      stageTimer(tx, { orgId: decision.org_id, decisionId: decision.id, step }, at);
    await timer("expire", expiry);
    if (decision.deadline_at) {
      const deadline = new Date(decision.deadline_at).getTime();
      await timer("remind", deadline);
      await timer("escalate", deadline + ESCALATE_AFTER_MS);
    }
  },
  readdressed: async (tx, before, decision, item, project) => {
    const kept = new Set(decision.addressees);
    for (const post of before.inbox_posts) {
      if (post.step !== "escalate" && !kept.has(post.accountId)) {
        await stageResolution(tx, before.org_id, post);
      }
    }
    resolveLegacyAfterCommit(tx, before, decision.stale_inbox_item_ids);
    await stageDecisionPosts(tx, { decision, item, project }, "notify");
  },
  closed: async (tx, decision) => {
    for (const post of decision.inbox_posts) await stageResolution(tx, decision.org_id, post);
    resolveLegacyAfterCommit(tx, decision, [
      ...decision.inbox_item_ids,
      ...decision.stale_inbox_item_ids,
    ]);
  },
};

/** Timer handlers lock the item and then the decision, just like an answer or reassignment. */
export async function runDecisionJob(ctx: DecisionsCtx, job: DecisionJob): Promise<void> {
  const {
    rows: [scope],
  } = await sql<{ mismatched: boolean }>`
    SELECT pg_catalog.current_setting('capybara.rls', true) = 'enforce'
      AND pg_catalog.current_setting('capybara.org_id', true) IS DISTINCT FROM ${job.orgId}
      AS mismatched
  `.execute(ctx.db);
  if (scope?.mismatched)
    throw new Error("Collab decision job has missing or mismatched organization scope");

  const db = collabDb(ctx.db, ctx);
  const { step } = job;
  if (step === "expire") {
    await expireDecision(db, job.orgId, job.decisionId, decisionEffects);
    return;
  }
  if (step !== "remind" && step !== "escalate") {
    throw new Error("Collab decision queue received a retired job after the drain");
  }
  await mutate(db, async (tx) => {
    const found = await tx
      .selectFrom("decisions")
      .select("item_id")
      .where("org_id", "=", job.orgId)
      .where("id", "=", job.decisionId)
      .executeTakeFirst();
    if (!found) return;
    const item = await tx
      .selectFrom("items")
      .selectAll()
      .where("org_id", "=", job.orgId)
      .where("id", "=", found.item_id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!item) return;
    const project = await tx
      .selectFrom("projects")
      .selectAll()
      .where("org_id", "=", job.orgId)
      .where("id", "=", item.project_id)
      .executeTakeFirstOrThrow();
    if (project.archived) return;
    if (step === "remind") await readdressOpen(tx, job.orgId, { itemId: item.id }, decisionEffects);
    const decision = await tx
      .selectFrom("decisions")
      .selectAll()
      .where("org_id", "=", job.orgId)
      .where("id", "=", job.decisionId)
      .forUpdate()
      .executeTakeFirst();
    if (decision?.state !== "open") return;
    await stageDecisionPosts(tx, { decision, item, project }, step);
  });
}

function clip(text: string, max: number): string {
  const cps = [...text];
  return cps.length <= max ? text : `${cps.slice(0, max - 1).join("")}…`;
}

type Bilingual = { zh: string; en: string };

/** The same text in both UI languages, each clipped to `max`. */
function both(zh: string, en: string, max: number): Bilingual {
  return { zh: clip(zh, max), en: clip(en, max) };
}

type Post = {
  accountId: string;
  kind: string;
  title: Bilingual;
  body: Bilingual;
  actions?: InboxAction[];
};

/** Who a notice or reminder goes to: the decision's stored recipients (see `readdressOpen`). */
function recipientsOf(decision: Decision): string[] {
  return decision.addressees.length > 0 ? decision.addressees : [decision.addressee_account_id];
}

/** A gate request's two answers, named in both UI languages (a question's labels are the asker's). */
// capybara:allow-module-state read-only constant
const GATE_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  approve: { zh: "批准", en: "Approve" },
  reject: { zh: "驳回", en: "Reject" },
};

/** An option's name: the gate's localized names, or the asker's text in both languages. */
function optionName(decision: Decision, o: DecisionOption): Bilingual {
  const gate = decision.kind === "gate" ? GATE_LABELS[o.id] : undefined;
  return gate ?? { zh: o.label, en: o.label };
}

/** An option's button label (clipped to the inbox's label length). */
function optionLabel(decision: Decision, o: DecisionOption): Bilingual {
  const name = optionName(decision, o);
  return { zh: clip(name.zh, LABEL_CHARS), en: clip(name.en, LABEL_CHARS) };
}

function optionButtonStyle(
  decision: Decision,
  optionId: string,
  recOptionId: string | undefined,
): "danger" | "primary" | undefined {
  if (optionId === "reject" && decision.kind === "gate") return "danger";
  if (optionId === recOptionId || (decision.kind === "gate" && optionId === "approve")) {
    return "primary";
  }
  return undefined;
}

function buildAddresseeBody(
  decision: Decision,
  options: readonly DecisionOption[],
  rec: { optionId: string; why: string } | null,
  buttons: boolean,
): Bilingual {
  // The question, option texts and the recommendation's reason are the asker's: both languages
  // carry them as written.
  const zh = [decision.question];
  const en = [decision.question];
  if (options.length > 0) {
    const names = options.map((o) => optionName(decision, o));
    zh.push(`选项：${names.map((n) => n.zh).join(" / ")}`);
    en.push(`Options: ${names.map((n) => n.en).join(" / ")}`);
  }
  if (rec) {
    const o = options.find((x) => x.id === rec.optionId);
    const name = o ? optionName(decision, o) : { zh: rec.optionId, en: rec.optionId };
    zh.push(`推荐：${name.zh}${rec.why ? `（${rec.why}）` : ""}`);
    en.push(`Recommended: ${name.en}${rec.why ? `: ${rec.why}` : ""}`);
  }
  if (!buttons) {
    zh.push("请在事项页面回答。");
    en.push("Answer it on the item's page.");
  }
  return both(zh.join("\n"), en.join("\n"), BODY_CHARS);
}

function buildOptionActions(
  decision: Decision,
  options: readonly DecisionOption[],
  rec: { optionId: string; why: string } | null,
): InboxAction[] {
  return options.map((o) => {
    const style = optionButtonStyle(decision, o.id, rec?.optionId);
    return {
      id: o.id,
      label: optionLabel(decision, o),
      ...(style !== undefined && { style }),
      uiAction: {
        contribution: PROJECTS,
        actionId: INBOX_ANSWER,
        payload: { decisionId: decision.id, optionId: o.id } satisfies AnswerPayload,
      },
    };
  });
}

/** A recipient's item (the first notice, or the reminder at the deadline). */
async function addresseeItem(
  db: CollabDb,
  orgId: string,
  { decision, item, project }: Loaded,
  reminder: boolean,
  recipient: string,
): Promise<Post> {
  const key = itemKey(project.key, item.number);
  const options = decision.options as DecisionOption[];
  const rec = decision.recommendation as { optionId: string; why: string } | null;
  // Buttons only for a person who may answer (a gate routed to the owner to pick a confirmer has
  // none), and only when every option fits; otherwise the item links to the decision's page.
  const canAnswer = (await answerersOf(db, orgId, decision, item)).includes(recipient);
  const buttons = canAnswer && options.length > 0 && options.length <= MAX_BUTTONS;
  const gate = decision.kind === "gate";
  return {
    accountId: recipient,
    kind: reminder ? "collab.decision.reminder" : "collab.decision",
    title: both(
      `${reminder ? "提醒：" : ""}${gate ? "请确认" : "请决策"} ${key} ${item.title}`,
      `${reminder ? "Reminder: " : ""}${gate ? "Confirm" : "Decide"} on ${key} ${item.title}`,
      TITLE_CHARS,
    ),
    body: buildAddresseeBody(decision, options, rec, buttons),
    ...(buttons && { actions: buildOptionActions(decision, options, rec) }),
  };
}

/** The project owner's item a day after the deadline (none when the owner is the addressee). */
async function escalation(ctx: EffectContext, { decision, item, project }: Loaded) {
  const waitingOn = recipientsOf(decision);
  // The owner asked to answer it is not told twice.
  if (waitingOn.includes(project.owner_account_id)) return null;
  const key = itemKey(project.key, item.number);
  const names = new Map(waitingOn.map((id) => [id, id]));
  try {
    for (const person of await ctx.people.get({ orgId: decision.org_id, accountIds: waitingOn })) {
      names.set(person.id, person.name ?? person.id);
    }
  } catch {
    // The ids stand in for the names.
  }
  const who = [...names.values()];
  return {
    accountId: project.owner_account_id,
    kind: "collab.decision.escalated",
    title: both(
      `${key} ${item.title} 有未回答的决策`,
      `Unanswered decision on ${key} ${item.title}`,
      TITLE_CHARS,
    ),
    body: both(
      `${who.join("、")} 在一天前的截止时间过后仍未回答：${decision.question}`,
      `${who.join(", ")} ${waitingOn.length > 1 ? "have" : "has"} not answered since the deadline a day ago: ${decision.question}`,
      BODY_CHARS,
    ),
  };
}
