import type { UiActionResult } from "@capybara-hq/plugin-sdk";
import { decisionEffects } from "../../decisions-queue.js";
import { requireRole } from "../../domain/access.js";
import type { DecisionHooks } from "../../domain/decision-state.js";
import { ARCHIVED_TOAST, CollabError, type CollabErrorCode } from "../../domain/errors.js";
import { invalidateItems } from "../../notify.js";
import type { ProjectRole } from "../../store/types.js";
import { agentAllowedFor } from "../../tools/common.js";
import { type ActionDeps, ActionPayloadError } from "../../ui/actions.js";
import { ITEM_QUERIES, type LocalText, type QueryName } from "../contract.js";

export type Toast = { zh: string; en: string };
export const text = (zh: string, en: string): Toast => ({ zh, en });

// capybara:allow-module-state read-only constant (results get copies)
export const ITEMS: readonly QueryName[] = ITEM_QUERIES;
// capybara:allow-module-state read-only constant (results get copies)
export const PROJECT_QUERIES: readonly QueryName[] = [
  "projects.list",
  "project.settings",
  ...ITEM_QUERIES,
];

/** What a person reads for each domain refusal (never the model-facing domain text). */
// capybara:allow-module-state read-only constant
export const REFUSALS: Readonly<Record<CollabErrorCode, Toast>> = {
  not_found: text(
    "找不到这个项目或事项，可能已被删除，或你不是项目成员。",
    "This project or item does not exist, or you are not a member of its project.",
  ),
  forbidden: text("你没有权限执行这个操作。", "You are not allowed to do this."),
  invalid_input: text(
    "输入无效，请检查后重试。",
    "The input is not valid. Check it and try again.",
  ),
  version_conflict: text(
    "事项刚被其他人修改，已刷新，请再试一次。",
    "Someone changed the item at the same moment. It was refreshed; try again.",
  ),
  invalid_transition: text(
    "不能从当前状态移到这个状态。",
    "The item cannot move from its current status to this one.",
  ),
  gated: text("进入这个状态需要确认人确认。", "Entering this status needs its confirmer."),
  assignment_changed: text(
    "请核对指派后重新发起确认。",
    "Review the assignments and request confirmation again.",
  ),
  invalid_assignee: text(
    "负责人必须是项目的所有者或成员。",
    "The responsible person must be an owner or member of the project.",
  ),
  no_longer_assigned: text("你已不再负责这个事项。", "You no longer work on this item."),
  archived: ARCHIVED_TOAST,
  watcher_limit: text(
    "此事项已有 64 位关注者，请等有空位后再试。",
    "This item already has 64 watchers. Try again when there is a place.",
  ),
};

/** Refusals an action words its own way. */
export type Overrides = Partial<Record<CollabErrorCode, Toast>>;

export function refusal(
  error: CollabError,
  overrides: Overrides = {},
  invalidate: readonly QueryName[] = ITEMS,
): UiActionResult {
  const toast = overrides[error.code] ?? REFUSALS[error.code];
  // Whatever refused, the page refetches: what it shows may be what made the action fail.
  return { toast, invalidate: [...invalidate] };
}

/** Runs an action body; a domain refusal becomes a toast. */
export async function refusing(
  body: () => Promise<UiActionResult>,
  overrides: Overrides = {},
  invalidate: readonly QueryName[] = ITEMS,
): Promise<UiActionResult> {
  try {
    const out = await body();
    // A toast is a refusal: the page refetches what it shows.
    return "toast" in out && out.toast && !out.invalidate
      ? { ...out, invalidate: [...invalidate] }
      : out;
  } catch (error) {
    if (error instanceof CollabError) return refusal(error, overrides, invalidate);
    throw error;
  }
}

/** {@link refusing} for the project settings and member actions (their queries refetch). */
export function refusingProject(
  body: () => Promise<UiActionResult>,
  overrides: Overrides = {},
): Promise<UiActionResult> {
  return refusing(body, overrides, PROJECT_QUERIES);
}

/** Writes as the clicking person, then invalidates open pages. */
export async function writing<T>(
  deps: ActionDeps,
  orgId: string,
  write: (hooks: DecisionHooks) => Promise<T>,
): Promise<T> {
  const out = await write(decisionEffects);
  await invalidateItems(deps.ctx, orgId);
  return out;
}

// --- payload reading -----------------------------------------------------------------------

export type Payload = Record<string, unknown>;

export function objectOf(payload: unknown): Payload {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new ActionPayloadError("the payload must be an object");
  }
  return payload as Payload;
}

export function reqString(p: Payload, name: string, max: number): string {
  const v = p[name];
  if (typeof v !== "string" || v.length > max) {
    throw new ActionPayloadError(`${name} is missing or too long`);
  }
  return v;
}

export function optString(p: Payload, name: string, max: number): string | undefined {
  return p[name] === undefined ? undefined : reqString(p, name, max);
}

/** A string, null (clear) or undefined (keep). */
export function nullableString(p: Payload, name: string, max: number): string | null | undefined {
  return p[name] === null ? null : optString(p, name, max);
}

export function reqVersion(p: Payload): number {
  const v = p.version;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new ActionPayloadError("version is missing or malformed");
  }
  return v;
}

export function optPriority(p: Payload): number | undefined {
  const v = p.priority;
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 4) {
    throw new ActionPayloadError("priority must be 0 to 4");
  }
  return v;
}

export function optLabels(p: Payload): string[] | undefined {
  const v = p.labels;
  if (v === undefined) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > 50 ||
    v.some((l) => typeof l !== "string" || l.length > 200)
  ) {
    throw new ActionPayloadError("labels must be a list of strings");
  }
  return v as string[];
}

export function optBool(p: Payload, name: string): boolean | undefined {
  const v = p[name];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new ActionPayloadError(`${name} must be a boolean`);
  return v;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
// capybara:allow-module-state read-only constant
export const ROLES: readonly ProjectRole[] = ["owner", "member", "guest"];
/** Long enough for any kernel id (accounts, agents). */
export const ID_MAX = 256;

export function optUuid(p: Payload, name: string): string | undefined {
  const v = p[name];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !UUID.test(v)) throw new ActionPayloadError(`${name} is malformed`);
  return v;
}

// --- shared checks -------------------------------------------------------------------------

export const AGENT_REFUSED = text(
  "负责人不能使用这个智能体，请选择负责人可用的智能体。",
  "The responsible person cannot use this agent. Pick one of the agents they may use.",
);

export const ITEM_INPUT = text(
  "请检查标题（1–200 字）、描述、截止日期、标签和父事项。",
  "Check the title (1–200 characters), description, due date, labels and parent.",
);

export async function agentUsable(
  deps: ActionDeps,
  orgId: string,
  accountId: string,
  agentId: string,
): Promise<boolean> {
  return agentAllowedFor(deps, orgId)(accountId, agentId);
}

/** The viewer's write access to an item's project, checked before any kernel lookup. */
export async function requireItemWrite(
  deps: ActionDeps,
  orgId: string,
  accountId: string,
  itemId: string,
) {
  const item = await deps.db
    .selectFrom("items")
    .select("project_id")
    .where("org_id", "=", orgId)
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (!item) throw new CollabError("not_found", "Item not found.");
  await requireRole(deps.db, orgId, accountId, item.project_id, "write");
}

/** Display names of accounts joined for a toast ("、" in zh, ", " in en). */
export async function namesFor(
  deps: ActionDeps,
  orgId: string,
  accountIds: string[],
): Promise<{ zh: string; en: string }> {
  const names: string[] = [];
  for (const id of accountIds) names.push(await personName(deps, orgId, id));
  return { zh: names.join("、"), en: names.join(", ") };
}

export async function statusName(
  deps: ActionDeps,
  orgId: string,
  itemId: string,
  key: string,
): Promise<LocalText> {
  const row = await deps.db
    .selectFrom("items as i")
    .innerJoin("item_types as t", (j) =>
      j.onRef("t.project_id", "=", "i.project_id").onRef("t.key", "=", "i.type"),
    )
    .innerJoin("statuses as s", "s.workflow_id", "t.workflow_id")
    .select(["s.name_zh", "s.name_en"])
    .where("i.org_id", "=", orgId)
    .where("i.id", "=", itemId)
    .where("s.key", "=", key)
    .executeTakeFirst();
  return row ? { zh: row.name_zh, en: row.name_en } : { zh: key, en: key };
}

async function personName(deps: ActionDeps, orgId: string, accountId: string): Promise<string> {
  try {
    const [p] = await deps.ctx.people.get({ orgId, accountIds: [accountId] });
    return p?.name ?? accountId;
  } catch {
    return accountId;
  }
}
