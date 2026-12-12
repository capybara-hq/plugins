import { randomUUID } from "node:crypto";
import {
  defineExtension,
  type ExtensionContext,
  platformOnly,
  type RouteCaller,
  type UsageCounterDay,
  type UsageCounterObservation,
  type UsageCounterProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Deployment config: the step of each increment, default 1. `.min(1)`, not `.positive()`: the
 * latter becomes `exclusiveMinimum`, outside the isolated tier's config subset.
 */
const DeploymentConfig = platformOnly(
  z.object({
    step: z
      .number()
      .int()
      .min(1)
      .default(1)
      .meta({
        purpose: {
          zh: "设置每次加一时计数增加的步长",
          en: "Sets how much the counter grows on each increment",
        },
      }),
  }),
);

type Db = ExtensionContext["db"];

/** Adds `step` to the org's `default` counter row and returns the new value. Call inside a transaction. */
async function bump(db: Db, orgId: string, step: number): Promise<number> {
  const row = await db
    .insertInto("counters")
    .values({ org_id: orgId, name: "default", n: step })
    .onConflict((oc) =>
      oc.columns(["org_id", "name"]).doUpdateSet((eb) => ({ n: eb("counters.n", "+", step) })),
    )
    .returning("n")
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** The org's current count (0 before its first increment). */
export async function currentCount(db: Db, orgId: string): Promise<number> {
  const row = await db
    .selectFrom("counters")
    .select("n")
    .where("org_id", "=", orgId)
    .where("name", "=", "default")
    .executeTakeFirst();
  return row === undefined ? 0 : Number(row.n);
}

/** One increment of the org's count: bumps it and records an event in one transaction; returns the new value. */
export async function applyInc(db: Db, orgId: string, step: number): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const n = await bump(trx, orgId, step);
    await trx.insertInto("events").values({ org_id: orgId, delta: step }).execute();
    return n;
  });
}

/**
 * The increment of a delayed job. The queue delivers at least once (a failure is retried, at most
 * 3 times), so the same jobId may be handled more than once: the unique `events.job_id` dedupes it.
 * In one transaction it first does `INSERT ... ON CONFLICT DO NOTHING` and bumps the org's count
 * only when a row was really inserted; a redelivery inserts nothing and the count stays. Returns
 * whether this delivery took effect.
 */
export async function applyDelayedInc(
  db: Db,
  orgId: string,
  jobId: string,
  step: number,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const ins = await trx
      .insertInto("events")
      .values({ org_id: orgId, job_id: jobId, delta: step })
      .onConflict((oc) => oc.column("job_id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (ins === undefined) return false;
    await bump(trx, orgId, step);
    return true;
  });
}

/**
 * The counter's report for the admin overview: one observation `count` for the requested day that
 * contains `now` (the count is a running total, observed now), none when no requested day does.
 */
export function countObservations(
  days: readonly UsageCounterDay[],
  count: number,
  now: Date,
): UsageCounterObservation[] {
  const at = now.getTime();
  const today = days.find((d) => Date.parse(d.from) <= at && at < Date.parse(d.to));
  if (today === undefined) return [];
  return [{ day: today.day, metric: "count", unit: "count", count, observedAt: now.toISOString() }];
}

/**
 * The data of a delayed increment: the org it counts for, its idempotency key and the step, taken
 * from the effective config of the request that queued it (a job carries only its data).
 */
type DelayedInc = { orgId: string; jobId: string; step: number };

/** A member route call's org and step. */
type Call = { orgId: string; step: number };

/**
 * The org and step of a route call. Every route is `member`, so the kernel has authenticated a
 * member of the org in the URL before the handler runs; trust only `caller.orgId`, never an org in
 * the body or query. `caller.config` is the effective config for that org: the step comes from it,
 * per call, not from the setup context.
 */
function callOf(caller: RouteCaller): Call {
  if (caller.access !== "member") throw new Error("example-counter routes are member routes");
  return { orgId: caller.orgId, step: DeploymentConfig.parse(caller.config).step };
}

/**
 * Reference plugin: a multi-replica-safe counter, one count per organization.
 * - The durable count lives in ctx.db (PG, updated atomically in a transaction), keyed by org; its
 *   tables carry `org_id` under row-level security. kv is only for temporary state with a TTL.
 * - The routes are `member` routes: the kernel authenticates a member of the org in the URL and
 *   passes the org as `caller.orgId`, the only org a handler trusts.
 * - The delayed job goes through ctx.queue and carries its org in the job data; the handler is
 *   idempotent by jobId and a unique constraint.
 * - `provide` exposes counter@1 with only the SDK's methods (readUsageCounters, for the org the
 *   kernel names); no other function sits on the provider object (the isolated runtime refuses
 *   custom methods), helpers stay outside it.
 */
export default defineExtension({
  name: "example-counter",
  version: "0.1.0-rc.7",
  sdk: "^0.1.0-rc.117",
  provides: [
    {
      value: "counter@1",
      purpose: {
        zh: "在管理概览的用量计数中报告当前计数",
        en: "Reports the current count in the admin overview's usage counters",
      },
    },
  ],
  config: { deployment: DeploymentConfig },
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "counters",
        purpose: {
          zh: "按组织保存计数器的当前值",
          en: "Stores each organization's current count",
        },
      },
      {
        value: "events",
        purpose: {
          zh: "按组织记录每一次加一；延迟任务带上任务 ID，保证同一任务只计一次",
          en: "Records each organization's increments; a delayed one carries its job id so the same job counts once",
        },
      },
    ],
  },
  permissions: {
    queue: {
      purpose: {
        en: "Schedule the demo's delayed counter increments and process them once per job ID.",
        zh: "安排演示计数器延迟加一，并按任务 ID 去重执行。",
      },
    },
    // On the isolated tier a queued job is handed to the kernel as a durable outbox effect
    outbox: {
      purpose: {
        en: "Hand the demo's delayed counter increments to the kernel durably, once per job ID.",
        zh: "将演示计数器的延迟加一任务按任务 ID 持久地交给内核执行。",
      },
    },
    // Member routes: a member of the org in the URL (`/plugins/example-counter/orgs/:orgId/...`)
    // with a personal API token; each org has its own count
    http: [
      {
        method: "POST",
        path: "/inc",
        access: "member",
        purpose: {
          zh: "组织成员将本组织的计数加一并返回新值",
          en: "Lets an organization member increment the organization's count and get the new value",
        },
      },
      {
        method: "GET",
        path: "/count",
        access: "member",
        purpose: {
          zh: "组织成员查看本组织的当前计数",
          en: "Lets an organization member read the organization's current count",
        },
      },
      {
        method: "POST",
        path: "/inc-later",
        access: "member",
        purpose: {
          zh: "组织成员为本组织安排一次稍后执行的加一任务",
          en: "Lets an organization member schedule an increment of the organization's count shortly after",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.queue.define<DelayedInc>("delayed-inc", async ({ orgId, jobId, step }) => {
      await applyDelayedInc(ctx.db, orgId, jobId, step);
    });

    ctx.http.registerRouter({
      "POST /inc": async (_req, caller) => {
        const { orgId, step } = callOf(caller);
        return Response.json({ count: await applyInc(ctx.db, orgId, step) });
      },
    });
    ctx.http.registerRouter({
      "GET /count": async (_req, caller) =>
        Response.json({ count: await currentCount(ctx.db, callOf(caller).orgId) }),
    });
    ctx.http.registerRouter({
      "POST /inc-later": async (_req, caller) => {
        const jobId = randomUUID();
        const job: DelayedInc = { ...callOf(caller), jobId };
        await ctx.queue.add("delayed-inc", job, { delayMs: 200, jobId });
        return Response.json({ jobId });
      },
    });

    const counter: UsageCounterProvider = {
      async readUsageCounters({ orgId, days }) {
        return countObservations(days, await currentCount(ctx.db, orgId), new Date());
      },
    };
    ctx.provide("counter@1", counter);
  },
});
