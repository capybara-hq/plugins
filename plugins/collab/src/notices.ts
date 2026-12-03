import { createHash } from "node:crypto";
import type { InboxPost } from "@capybara-hq/plugin-sdk";
import { PROJECTS } from "./constants.js";
import { isWatcherActivity, watcherIds } from "./domain/internal.js";
import { itemKey } from "./events/effects.js";
import { type CollabDb, effectsOf } from "./store/db.js";
import type { Actor } from "./store/types.js";

/** The inbox action that takes the agent off an item (`projects` component). */
export const STOP_AGENT_ACTION = "inbox.stop-agent";

// capybara:allow-module-state read-only constant
const WATCHER_COPY = {
  status_changed: { zh: "事项状态已变更。", en: "The item status changed." },
  commented: { zh: "事项有新评论。", en: "The item has a new comment." },
  decision_answered: { zh: "事项上的决策已答复。", en: "A decision on the item was answered." },
} as const;

/** Inbox titles are capped at 200 characters (`INBOX_LIMITS.titleChars`). */
const TITLE_MAX = 200;

/** An item as the assignment notice describes it. */
export interface NoticeItem {
  id: string;
  /** `<PROJECT>-<n>`. */
  key: string;
  title: string;
  responsibleAccountId: string;
  executingAgentId: string | null;
  /**
   * The assignment this notice is about (its activity entry): the inbox item is deduped per item
   * and assignment, so a retried notice never doubles up.
   */
  assignmentId: string;
}

/** The payload of a {@link STOP_AGENT_ACTION} button: the pair the notice was about. */
export interface StopPayload {
  itemId: string;
  agentId: string;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** The same text in both UI languages, each clipped to `max`. */
function both(zh: string, en: string, max: number): { zh: string; en: string } {
  return { zh: clip(zh, max), en: clip(en, max) };
}

function itemLink(key: string): string {
  return `/p/collab/projects?item=${key}`;
}

/**
 * Tells the responsible person an item was handed to them (and to which agent), with a button
 * that stops the agent. Skipped when they assigned it themselves (in person or through their own
 * agent).
 */
async function stageAssignment(
  tx: CollabDb,
  orgId: string,
  item: NoticeItem,
  byActor: Actor,
): Promise<void> {
  if (byActor.accountId === item.responsibleAccountId) return;
  const { ctx } = effectsOf(tx);
  let agentName: string | undefined;
  if (item.executingAgentId) {
    try {
      const agents = await ctx.agents.usableBy({ orgId, accountId: item.responsibleAccountId });
      agentName = agents.find((a) => a.id === item.executingAgentId)?.name;
    } catch (err) {
      ctx.log.warn("collab could not read agent names for an assignment notice", { orgId, err });
    }
  }
  const payload: StopPayload | undefined = item.executingAgentId
    ? { itemId: item.id, agentId: item.executingAgentId }
    : undefined;
  const dedupeKey = `collab.assigned-${item.id}-${item.assignmentId}`;
  await stageInboxPost(tx, {
    orgId,
    accountId: item.responsibleAccountId,
    kind: "collab.assigned",
    title: both(
      `${item.key} 已指派给你：${item.title}`,
      `${item.key} assigned to you: ${item.title}`,
      TITLE_MAX,
    ),
    body: item.executingAgentId
      ? {
          zh: `${agentName ?? "你的智能体"}正在处理。`,
          en: `${agentName ?? "Your agent"} is working on it.`,
        }
      : "",
    link: itemLink(item.key),
    actions: payload
      ? [
          {
            id: "stop",
            label: { zh: "停止智能体", en: "Stop agent" },
            style: "danger",
            uiAction: { contribution: PROJECTS, actionId: STOP_AGENT_ACTION, payload },
          },
        ]
      : [],
    dedupeKey,
  });
}

/** Asks the project owner to pick who gets an item whose default assignment matched no one or several. */
async function stageHandoff(
  tx: CollabDb,
  orgId: string,
  row: { activityId: string; itemId: string; key: string; title: string; ownerAccountId: string },
  detail: { status?: string; functionLabel?: string },
): Promise<void> {
  const who = detail.functionLabel
    ? {
        zh: `项目中没有唯一一位成员具备职能“${detail.functionLabel}”`,
        en: `No single project member has the function "${detail.functionLabel}"`,
      }
    : { zh: "配置的成员已不在项目中", en: "The configured member is no longer in the project" };
  const status = detail.status ?? "?";
  const dedupeKey = `collab.handoff-${row.itemId}-${row.activityId}`;
  await stageInboxPost(tx, {
    orgId,
    accountId: row.ownerAccountId,
    kind: "collab.handoff",
    title: both(
      `请选择 ${row.key} 的负责人：${row.title}`,
      `Pick who gets ${row.key}: ${row.title}`,
      TITLE_MAX,
    ),
    body: {
      zh: `${who.zh}，因此 ${row.key} 进入“${status}”时保留了原来的指派。请在事项页面指派。`,
      en: `${who.en}, so ${row.key} kept its assignment when it entered "${status}". Assign it on the item page.`,
    },
    link: itemLink(row.key),
    dedupeKey,
  });
}

/** Stable per recipient and intent, including when account IDs reach their maximum length. */
export function inboxEffectKey(accountId: string, postKey: string): string {
  return createHash("sha256")
    .update(JSON.stringify([accountId, postKey]))
    .digest("hex");
}

export async function stageInboxPost(
  db: CollabDb,
  post: InboxPost & { dedupeKey: string },
): Promise<void> {
  const { ctx, tx } = effectsOf(db);
  await ctx.inbox.post(post, {
    tx,
    idempotencyKey: inboxEffectKey(post.accountId, post.dedupeKey),
  });
}

interface Pair {
  accountId: string | null;
  agentId: string | null;
}

/** Stage notices against the same snapshot that records the activity. */
export async function stageActivityNotices(
  tx: CollabDb,
  orgId: string,
  itemId: string,
  activityId: string,
  actor: Actor,
  kind: string,
  detail: Record<string, unknown>,
): Promise<void> {
  const watcherActivity = isWatcherActivity(kind);
  const recipients = watcherActivity
    ? (await watcherIds(tx, orgId, itemId)).filter((accountId) => accountId !== actor.accountId)
    : [];
  const from = detail.from as Pair | undefined;
  const to = detail.to as Pair | undefined;
  const assignment =
    (kind === "created" || kind === "assigned") &&
    to?.accountId &&
    (from?.accountId !== to.accountId || (to.agentId && from?.agentId !== to.agentId));
  if (recipients.length === 0 && kind !== "handoff_unresolved" && !assignment) return;

  const row = await tx
    .selectFrom("items as i")
    .innerJoin("projects as p", (j) =>
      j.onRef("p.id", "=", "i.project_id").onRef("p.org_id", "=", "i.org_id"),
    )
    .select(["i.number", "i.title", "p.key as projectKey", "p.owner_account_id"])
    .where("i.org_id", "=", orgId)
    .where("i.id", "=", itemId)
    .executeTakeFirstOrThrow();
  const key = itemKey(row.projectKey, row.number);

  if (watcherActivity) {
    for (const accountId of recipients) {
      await stageInboxPost(tx, {
        orgId,
        accountId,
        kind: "collab.watched",
        title: both(
          `关注的事项 ${key}：${row.title}`,
          `Item you follow ${key}: ${row.title}`,
          TITLE_MAX,
        ),
        body: WATCHER_COPY[kind],
        link: itemLink(key),
        dedupeKey: `collab.watched-${activityId}`,
      });
    }
  } else if (kind === "handoff_unresolved") {
    await stageHandoff(
      tx,
      orgId,
      { activityId, itemId, key, title: row.title, ownerAccountId: row.owner_account_id },
      detail,
    );
  } else if (assignment && to?.accountId) {
    await stageAssignment(
      tx,
      orgId,
      {
        id: itemId,
        key,
        title: row.title,
        responsibleAccountId: to.accountId,
        executingAgentId: to.agentId,
        assignmentId: activityId,
      },
      actor,
    );
  }
}
