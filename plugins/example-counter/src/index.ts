import { randomUUID } from "node:crypto";
import { defineExtension, type ExtensionContext, platformOnly } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/** 部署级配置：每次递增的步长，默认 1。 */
const DeploymentConfig = platformOnly(
  z.object({
    step: z
      .number()
      .int()
      .positive()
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

/** counters 行 `default` 加 step 并返回新值。调用方须已处于事务中。 */
async function bump(db: Db, step: number): Promise<number> {
  const row = await db
    .insertInto("counters")
    .values({ name: "default", n: step })
    .onConflict((oc) => oc.column("name").doUpdateSet((eb) => ({ n: eb("counters.n", "+", step) })))
    .returning("n")
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** 一次递增：同一事务里加计数并记一条事件，返回新值。 */
export async function applyInc(db: Db, step: number): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const n = await bump(trx, step);
    await trx.insertInto("events").values({ delta: step }).execute();
    return n;
  });
}

/**
 * 延迟任务的递增。队列是至少一次投递（失败会重试，最多 3 次），同一个 jobId 的处理可能执行多次，
 * 所以靠 events.job_id 的唯一约束去重：同一事务里先 `INSERT ... ON CONFLICT DO NOTHING`，
 * 只有真的插入了一行才递增；重复投递时插入为空，计数不变。返回是否本次生效。
 */
export async function applyDelayedInc(db: Db, jobId: string, step: number): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const ins = await trx
      .insertInto("events")
      .values({ job_id: jobId, delta: step })
      .onConflict((oc) => oc.column("job_id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (ins === undefined) return false;
    await bump(trx, step);
    return true;
  });
}

/**
 * 参考插件：多副本安全的计数器。
 * - 持久计数放 ctx.db（PG，事务内原子更新）；kv 只适合带 TTL 的临时状态；
 * - 延迟任务走 ctx.queue，handler 用 jobId + 唯一约束保证幂等；
 * - 通过 provide 对外暴露 counter@1 能力。
 */
export default defineExtension({
  name: "example-counter",
  version: "0.1.0-rc.4",
  sdk: "^0.1.0-rc.64",
  provides: [
    {
      value: "counter@1",
      purpose: {
        zh: "向依赖 counter@1 的扩展提供读取当前计数的能力（示例扩展点）",
        en: "Lets extensions that require counter@1 read the current count (an example extension point)",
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
          zh: "保存计数器的当前值",
          en: "Stores the counter's current value",
        },
      },
      {
        value: "events",
        purpose: {
          zh: "记录每一次加一；延迟任务带上任务 ID，保证同一任务只计一次",
          en: "Records each increment; a delayed one carries its job id so the same job counts once",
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
    http: [
      // A deployment-wide demo: anyone may call it (public writes are rate-limited per client IP)
      {
        method: "POST",
        path: "/inc",
        access: "public",
        purpose: {
          zh: "公开的演示接口：将计数加一并返回新值",
          en: "A public demo route that increments the counter and returns the new value",
        },
      },
      {
        method: "GET",
        path: "/count",
        access: "public",
        purpose: {
          zh: "公开的演示接口：返回当前计数",
          en: "A public demo route that returns the current count",
        },
      },
      {
        method: "POST",
        path: "/inc-later",
        access: "public",
        purpose: {
          zh: "公开的演示接口：安排一次稍后执行的加一任务",
          en: "A public demo route that schedules an increment to run shortly after",
        },
      },
    ],
  },
  setup(ctx) {
    const { step } = DeploymentConfig.parse(ctx.config);

    const current = async (): Promise<number> => {
      const row = await ctx.db
        .selectFrom("counters")
        .select("n")
        .where("name", "=", "default")
        .executeTakeFirst();
      return row === undefined ? 0 : Number(row.n);
    };

    ctx.queue.define<{ jobId: string }>("delayed-inc", async ({ jobId }) => {
      await applyDelayedInc(ctx.db, jobId, step);
    });

    ctx.http.route("POST", "/inc", async () =>
      Response.json({ count: await applyInc(ctx.db, step) }),
    );
    ctx.http.route("GET", "/count", async () => Response.json({ count: await current() }));
    ctx.http.route("POST", "/inc-later", async () => {
      const jobId = randomUUID();
      await ctx.queue.add("delayed-inc", { jobId }, { delayMs: 200, jobId });
      return Response.json({ jobId });
    });

    ctx.provide("counter@1", { get: current });
  },
});
