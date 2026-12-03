import type { TriggerFactValue } from "@capybara-hq/plugin-sdk";
import { dueDateOf } from "../domain/due.js";
import { isAgent, watcherIds } from "../domain/internal.js";
import { type CollabDb, type EffectContext, effectsOf } from "../store/db.js";
import type { Actor, Item, StatusCategory } from "../store/types.js";
import { EVENT_DECLARATIONS } from "./declarations.js";
import {
  clipBytes,
  type StoredDetail,
  type SummaryDetail,
  type SummaryNames,
  storedDetail,
  summarize,
} from "./summary.js";

/** Kernel limits on a fact string and a subject title, in UTF-8 bytes. */
const FACT_STRING_BYTES = 256;
const FACT_LIST_ITEMS = 64;
const TITLE_BYTES = 1024;

/** The item's key as people and models see it: `<PROJECT>-<n>`. */
export function itemKey(projectKey: string, number: number): string {
  return `${projectKey}-${number}`;
}

/** What the event needs beyond the item row. */
export interface OutboxExtra {
  actor: Actor;
  projectKey: string;
  statusCategory: StatusCategory;
  changedFields?: string[];
  /** Directed types (declared `directed`, and only those): the pair the event is addressed to. */
  audience?: { accountId: string; agentId: string };
  detail?: SummaryDetail;
  /**
   * The dedupe key when the event is not an item version (comments, links, artifacts do not bump
   * the version and key on their own ids). Default `<type>-<item id>-<item version>`.
   */
  dedupeKey?: string;
  /** `decision.answered`: the decision, whose id keys the event instead of the item version. */
  decisionId?: string;
}

function dedupeKeyFor(type: string, item: Item, extra: OutboxExtra): string {
  if (extra.dedupeKey) return extra.dedupeKey;
  if (type === "decision.answered") {
    if (!extra.decisionId) throw new Error("decision.answered needs the decision id");
    return `${type}-${item.id}-${extra.decisionId}`;
  }
  return `${type}-${item.id}-${item.version}`;
}

function clipList(values: string[]): string[] {
  return values.slice(0, FACT_LIST_ITEMS).map((v) => clipBytes(v, FACT_STRING_BYTES));
}

/** Stages the event in the same transaction as the item change. */
export async function stageEvent(
  tx: CollabDb,
  orgId: string,
  type: string,
  item: Item,
  extra: OutboxExtra,
): Promise<void> {
  const declared = EVENT_DECLARATIONS.find((d) => d.type === type);
  if (!declared) throw new Error(`Event type ${type} is not declared.`);
  // A directed event wakes exactly the pair it names; a broadcast one names nobody.
  if (declared.directed !== (extra.audience !== undefined)) {
    throw new Error(
      declared.directed
        ? `Event type ${type} is directed and needs an audience.`
        : `Event type ${type} is broadcast and takes no audience.`,
    );
  }
  const key = itemKey(extra.projectKey, item.number);
  const facts: Record<string, TriggerFactValue> = {
    projectKey: clipBytes(extra.projectKey, FACT_STRING_BYTES),
    itemType: clipBytes(item.type, FACT_STRING_BYTES),
    status: clipBytes(item.status_key, FACT_STRING_BYTES),
    statusCategory: extra.statusCategory,
    priority: item.priority,
    labels: clipList(item.labels),
    changedFields: clipList(extra.changedFields ?? []),
    watchers: await watcherIds(tx, orgId, item.id),
  };
  const due = dueDateOf(item);
  if (due) facts.dueDate = due;
  if (item.responsible_account_id) facts.responsibleAccountId = item.responsible_account_id;
  if (item.executing_agent_id) facts.executingAgentId = item.executing_agent_id;
  // Trigger subjects accept absolute HTTP URLs. The in-app link comes from TriggerSource.subjectLink.
  const subject = {
    kind: "item",
    id: item.id,
    title: clipBytes(`${key} ${item.title}`, TITLE_BYTES),
  };
  const { ctx, tx: transaction } = effectsOf(tx);
  const detail = storedDetail(key, item.title, {
    ...(extra.changedFields ? { changedFields: extra.changedFields } : {}),
    ...extra.detail,
  });
  const dedupeKey = dedupeKeyFor(type, item, extra);
  const { actor } = extra;
  const cause =
    isAgent(actor) && actor.causeHandle
      ? { handle: actor.causeHandle }
      : { accountId: actor.accountId };
  await ctx.triggers.emit(
    {
      orgId,
      type,
      subject,
      facts,
      summary: summarize(type, detail, await namesFor(ctx, orgId, actor, detail, new Map())),
      dedupeKey,
      ...(extra.audience ? { audience: extra.audience } : {}),
      cause,
    },
    { idempotencyKey: dedupeKey, tx: transaction },
  );
}

/** A lookup memoized for one event, never across them. */
function memo<T>(names: Map<string, Promise<unknown>>, key: string, load: () => Promise<T>) {
  let hit = names.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = load();
    names.set(key, hit);
  }
  return hit;
}

async function personName(
  ctx: EffectContext,
  orgId: string,
  accountId: string,
  names: Map<string, Promise<unknown>>,
): Promise<string> {
  return memo(names, `person-${accountId}`, async () => {
    try {
      const [view] = await ctx.people.get({ orgId, accountIds: [accountId] });
      return view?.name || accountId;
    } catch (err) {
      ctx.log.warn("collab could not name a person in an event", { orgId, err });
      return accountId;
    }
  });
}

async function agentName(
  ctx: EffectContext,
  orgId: string,
  accountId: string,
  agentId: string,
  names: Map<string, Promise<unknown>>,
): Promise<string> {
  const agents = await memo(names, `agents-${accountId}`, async () => {
    try {
      return await ctx.agents.usableBy({ orgId, accountId });
    } catch (err) {
      ctx.log.warn("collab could not name an agent in an event", { orgId, err });
      return [];
    }
  });
  return agents.find((a) => a.id === agentId)?.name || agentId;
}

/** `Li` or `PM (agent of Li)` for the actor; the assignment pair's names. */
async function namesFor(
  ctx: EffectContext,
  orgId: string,
  actor: Actor,
  detail: StoredDetail,
  names: Map<string, Promise<unknown>>,
): Promise<SummaryNames> {
  const person = await personName(ctx, orgId, actor.accountId, names);
  const out: SummaryNames = {
    actor: isAgent(actor)
      ? `${await agentName(ctx, orgId, actor.accountId, actor.agentId, names)} (agent of ${person})`
      : person,
  };
  const responsible = detail.responsibleAccountId;
  if (responsible) out.responsible = await personName(ctx, orgId, responsible, names);
  if (detail.executingAgentId) {
    out.agent = await agentName(
      ctx,
      orgId,
      responsible ?? actor.accountId,
      detail.executingAgentId,
      names,
    );
  }
  return out;
}
