import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type ConversationEvent,
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  eventsOf,
  fakeExtensionEntry,
  type Harness,
  type KernelSchemaDb,
  kernelDb,
  MAINTENANCE_QUEUE_NAME,
  TEST_PASSWORD as PW,
  replicaOf,
  runJobId,
  SANDBOX_LOCK_TTL_MS,
  SANDBOX_RESTARTED_NOTICE,
  SANDBOX_STARTED_NOTICE,
  SANDBOX_SUSPEND_JOB,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
  waitFor,
  waitForTerminal,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDockerSandbox } from "../src/index.js";
import {
  buildTestImages,
  docker,
  dockerAvailable,
  type SocketProxy,
  startSocketProxy,
  type TestImages,
} from "./docker-env.js";

/**
 * The M5 segment 2 acceptance on this plugin (dual replica): two kernel processes (api / worker)
 * share PG / Redis, with model-fake, the object store fake `fake-object-store` (SeaweedFS) and the
 * real Docker sandbox (runc, through the socket proxy of capybara-hq/core's
 * docker/sandbox-proxy, no public network), all over
 * HTTP. The same flow on the kernel's fake sandbox is core's `sandbox-artifacts.dual.test.ts`; here it
 * checks the real container (same container after the takeover, the dead replica's command killed
 * inside it, stopped on suspend and started again on resume). The conversation works in its
 * owner's default device: the container is `cap-device-<deviceId>`, its state is the
 * device's `device_instances` row, and `FetchAttachment` copies an attachment to
 * `/workspace/attachments/<first 12 hex digits of the conversation id>/`:
 *
 * 1. 预签名直传附件（CSV）→ finalize；
 * 2. `FetchAttachment` copies the attachment into the device (first use: the device's file
 *    system and instance are created), then the agent processes it with `Bash`;
 * 3. `Deliver` 交付产物 → `artifact_created` → 下载路由 302 到预签名地址，内容一致；
 * 4. the replica running a `Bash` call (a command longer than the lease TTL) is killed ->
 *    the survivor takes over the run (result unknown); the next call runs at once under a shared
 *    lease beside the dead replica's command, reusing the same container (files kept, no
 *    "restarted" notice); once the dead replica's lease has expired (TTL 60 s), the next call finds
 *    its holder record and kills only its command by its tag (`kill`);
 * 5. 空闲到期（把 last_used_at 拨回去）后由维护任务休眠 → 状态 suspended、容器已停止 → 下一次调用
 *    透明恢复，文件还在、没有提示，状态回到 running。
 *
 * Skipped without Docker.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const SANDBOX_DOCKER = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
/** The scripted model provider (a devDependency): `tool:<key>:<json>` makes it call a tool. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";

const CSV = "fruit,qty\napple,3\npear,5\nplum,7\n";
const TOTAL = "total=15";

type Json = Record<string, unknown>;
type Res = { status: number; json: Json; location: string | null };
type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>["payload"];

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

describe.skipIf(!dockerAvailable)("M5 第二段双副本验收（沙箱 + 产物）", () => {
  const network = `capybara-sandbox-seg2-${randomUUID().slice(0, 8)}`;
  let pgc: TestContainer;
  let rdc: TestContainer;
  let s3: TestS3;
  let images: TestImages;
  let proxy: SocketProxy;
  let h: Harness;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let redis: Redis;
  let maint: Queue;
  let base = "";
  const cookies = new Map<string, string>();
  /** The devices the test used (`cap-device-<id>`), removed with their volumes at the end. */
  const devices: string[] = [];

  /** 指定副本发请求（带登录 cookie，不跟随重定向）。 */
  async function at(i: 0 | 1, method: string, path: string, body?: unknown): Promise<Res> {
    const res = await fetch(`http://127.0.0.1:${h.replicas[i].port}${path}`, {
      method,
      redirect: "manual",
      headers: {
        "x-capybara-csrf": "1",
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(replicaOf(res)).toBe(i);
    for (const c of res.headers.getSetCookie()) {
      const [pair = ""] = c.split(";");
      const eq = pair.indexOf("=");
      cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get("location"),
      json: (text === "" ? {} : JSON.parse(text)) as Json,
    };
  }

  beforeAll(async () => {
    [pgc, rdc, s3, images, proxy] = await Promise.all([
      startTestPostgres(),
      startTestRedis(),
      startTestS3(),
      buildTestImages(),
      startSocketProxy(),
    ]);
    redis = new Redis(rdc.url);
    await redis.flushdb();
    h = await createDualReplicaHarness({
      resolveFrom: PLUGIN_DIR,
      extensions: [MODEL_FAKE, OBJECT_STORE, SANDBOX_DOCKER],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      extensionConfig: {
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
        "device-docker": {
          endpoint: proxy.endpoint,
          runtime: "runc", // CI Docker daemons need not have gVisor registered.
          network,
          egressProxyImage: images.egressImage,
        },
      },
      config: {
        auth: { cookieSecure: false },
        // 短锁期与 stalled 检测间隔：被杀副本持有的运行任务约 1.5 秒后由存活副本接手
        runtime: { jobLockMs: 1000, stalledIntervalMs: 500 },
        sandbox: {
          image: images.sandboxImage,
          // no public network: the database baseline denies it until the platform opens it
          limits: { memoryMb: 512, suspendAfterIdleMinutes: 1 },
        },
        // the provider that makes a person's default device (no default without it)
        devices: { defaultProvider: "device-docker" },
      },
    });
    raw = createDb(h.dbUrl, 3);
    db = kernelDb(raw);
    maint = new Queue(MAINTENANCE_QUEUE_NAME, { connection: redis });

    await createLocalAccount(db, "owner", "O");
    const login = await at(0, "POST", "/api/v1/auth/login", { login: "owner", password: PW });
    expect(login.status).toBe(200);
    const org = await at(1, "POST", "/api/v1/orgs", { name: "Acme" });
    expect(org.status, JSON.stringify(org.json)).toBe(201);
    base = `/api/v1/orgs/${(org.json.org as { id: string }).id}`;
    const mf = await at(1, "PUT", `${base}/extensions/model-fake`, { enabled: true });
    expect(mf.status, JSON.stringify(mf.json)).toBe(200);
    // device-provider@2 is org-scoped: the provider makes devices only where it is on
    const dd = await at(1, "PUT", `${base}/extensions/device-docker`, { enabled: true });
    expect(dd.status, JSON.stringify(dd.json)).toBe(200);
    // a cold run builds the sandbox image (about 1.5 GB) once, shared by the files
  }, 1_200_000);

  afterAll(async () => {
    await h?.stop();
    if (proxy && images) {
      const p = createDockerSandbox({
        endpoint: proxy.endpoint,
        runtime: "runc",
        network,
        egressProxyImage: images.egressImage,
      });
      for (const e of devices) {
        const name = `cap-device-${e}`;
        await p.destroyByName(name, AbortSignal.timeout(60_000), null).catch(() => undefined);
        await p.destroyFileSystemByName(name, AbortSignal.timeout(60_000)).catch(() => undefined);
      }
    }
    await docker("network", "rm", network).catch(() => undefined);
    await maint?.close();
    await redis?.quit();
    await raw?.destroy();
    await Promise.all([pgc?.stop(), rdc?.stop(), s3?.stop(), proxy?.stop()]);
    await images?.remove();
  }, 180_000);

  /** 预签名直传一个附件并 finalize，返回 id（建、finalize 分别打在两个副本上）。 */
  async function uploadAttachment(name: string, contentType: string, bytes: Buffer) {
    const c = await at(0, "POST", `${base}/files`, {
      name,
      contentType,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      purpose: "composer",
    });
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const id = (c.json.file as { id: string }).id;
    const up = c.json.upload as {
      method: "PUT" | "POST";
      url: string;
      headers: Record<string, string>;
      fields?: Record<string, string>;
    };
    let res: Response;
    if (up.method === "PUT") {
      res = await fetch(up.url, { method: "PUT", headers: up.headers, body: bytes });
    } else {
      const form = new FormData();
      for (const [k, v] of Object.entries(up.fields ?? {})) form.append(k, v);
      form.append("file", new Blob([new Uint8Array(bytes)], { type: contentType }));
      res = await fetch(up.url, { method: "POST", headers: up.headers, body: form });
    }
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const f = await at(1, "POST", `${base}/files/${id}/finalize`);
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    return id;
  }

  /** 第 n 个终态（须为 run_finished）对应 run 的事件与最后一条 tool_result。 */
  async function finished(convId: string, n: number, timeoutMs = 120_000) {
    const term = await waitForTerminal(db, convId, n, timeoutMs);
    const last = term[n - 1] as ConversationEvent;
    expect(last.type, JSON.stringify(last.payload)).toBe("run_finished");
    const evs = (await eventsOf(db, convId)).filter((e) => e.runId === last.runId);
    const result = ofType(evs, "tool_result").at(-1)?.payload;
    expect(result).toBeDefined();
    return { evs, result: result as ToolResult };
  }

  async function send(i: 0 | 1, convId: string, key: string, input: unknown) {
    const r = await at(i, "POST", `${base}/conversations/${convId}/messages`, {
      text: `tool:${key}:${JSON.stringify(input)}`,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
  }

  const containerOf = async (deviceId: string) =>
    JSON.parse(await docker("inspect", `cap-device-${deviceId}`))[0] as {
      Id: string;
      State: { Running: boolean };
    };

  const instanceRow = (deviceId: string) =>
    db
      .selectFrom("device_instances")
      .select(["status", "handle", "generation"])
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();

  /** The instance status the conversation page shows (`null`: no live instance). */
  const instanceStatus = async (i: 0 | 1, convPath: string) => {
    const r = await at(i, "GET", `${convPath}/device`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const env = r.json.device as { instance: { status: string } | null } | null;
    return env?.instance?.status ?? null;
  };

  it("附件 → Bash 处理 → 交付产物 → 杀执行副本后续跑复用沙箱 → 空闲休眠后恢复", async () => {
    const ag = await at(0, "POST", `${base}/agents`, {
      definition: {
        name: "Analyst",
        instructions: "Use the sandbox.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: [],
      },
      visibility: "org",
    });
    expect(ag.status, JSON.stringify(ag.json)).toBe(201);
    const agentId = (ag.json.agent as { id: string }).id;
    const conv = await at(1, "POST", `${base}/conversations`, { agentId });
    expect(conv.status, JSON.stringify(conv.json)).toBe(201);
    const convId = (conv.json.conversation as { id: string }).id;
    const { device_id: deviceId } = await db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", convId)
      .executeTakeFirstOrThrow();
    if (deviceId === null) throw new Error("the conversation is not bound to a device");
    devices.push(deviceId);
    const convPath = `${base}/conversations/${convId}`;
    const attachments = `/workspace/attachments/${convId.replaceAll("-", "").slice(0, 12)}`;

    // ---- 1. 上传附件 ----
    const fileId = await uploadAttachment("fruit.csv", "text/csv", Buffer.from(CSV));
    // 附件单独一条消息发出（model-fake 把文本附件的正文拼进最后一条用户文本，`tool:` 指令须独占一条）
    const m1 = await at(1, "POST", `${convPath}/messages`, {
      text: "echo:here is the data",
      files: [fileId],
    });
    expect(m1.status, JSON.stringify(m1.json)).toBe(202);
    const [t1] = await waitForTerminal(db, convId, 1, 30_000);
    expect(t1?.type).toBe("run_finished");
    // only the attachment is registered: no instance yet
    expect(await instanceStatus(0, convPath)).toBeNull();

    // ---- 2. FetchAttachment copies the attachment (first use: creates the sandbox), Bash processes it ----
    await send(0, convId, "FetchAttachment", { file: "fruit.csv" });
    const r2 = await finished(convId, 2);
    expect(r2.result.isError, r2.result.content).toBe(false);
    expect(r2.result.content.startsWith(SANDBOX_STARTED_NOTICE)).toBe(true);
    expect(r2.result.content).toContain(`${attachments}/fruit.csv`);
    await send(0, convId, "Bash", {
      description: "Test step",
      command:
        "mkdir -p /workspace/out && awk -F, 'NR>1{s+=$2} END{print \"total=\" s}' " +
        `${attachments}/fruit.csv | tee /workspace/out/summary.txt`,
    });
    const r2b = await finished(convId, 3);
    expect(r2b.result.isError, r2b.result.content).toBe(false);
    expect(r2b.result.content).not.toContain(SANDBOX_STARTED_NOTICE);
    expect(r2b.result.content).toContain(TOTAL);
    expect(await instanceStatus(1, convPath)).toBe("running");
    const c2 = await containerOf(deviceId);
    expect(c2.State.Running).toBe(true);
    const row2 = await instanceRow(deviceId);
    // the device's file system: its volumes include command history and background records
    const volumes = (await docker("volume", "ls", "-q", "--filter", `name=cap-device-${deviceId}-`))
      .split("\n")
      .filter((v) => v !== "")
      .sort();
    expect(volumes).toEqual([
      `cap-device-${deviceId}-bg`,
      `cap-device-${deviceId}-egress-conf`,
      `cap-device-${deviceId}-services`,
      `cap-device-${deviceId}-skills`,
      `cap-device-${deviceId}-workspace`,
    ]);

    // ---- 3. 交付产物 → artifact_created → 下载 ----
    await send(1, convId, "Deliver", {
      file_path: "/workspace/out/summary.txt",
      name: "summary.txt",
    });
    const r3 = await finished(convId, 4);
    expect(r3.result.isError, r3.result.content).toBe(false);
    expect(r3.result.content).toMatch(/^Delivered summary\.txt \(9 bytes, text\/plain\)/);
    const [art] = ofType(r3.evs, "artifact_created");
    expect(art?.payload).toMatchObject({
      name: "summary.txt",
      contentType: "text/plain",
      size: TOTAL.length + 1,
      sourcePath: "/workspace/out/summary.txt",
    });
    const artifactId = art?.payload.artifactId as string;
    const dl = await at(0, "GET", `${convPath}/artifacts/${artifactId}/download`);
    expect(dl.status).toBe(302);
    const got = await fetch(dl.location as string);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe(`${TOTAL}\n`);

    // ---- 4. Bash 执行中杀掉执行这次运行的副本，另一个副本续跑 ----
    // 命令比锁的 TTL（60 秒）长、在默认超时（120 秒）之内：接手时它还在跑，必须由接手方杀掉
    await send(0, convId, "Bash", {
      description: "Test step",
      command: "touch /workspace/step4-started && sleep 300 && touch /workspace/step4-finished",
    });
    // 命令确实在容器里跑起来了（沙箱锁在执行副本手里）
    await waitFor(
      async () =>
        (await docker("exec", `cap-device-${deviceId}`, "ls", "/workspace"))
          .split("\n")
          .includes("step4-started"),
      60_000,
      "step 4 command running",
      200,
    );
    const running = await db
      .selectFrom("runs")
      .select(["id", "job_id", "trigger_seq"])
      .where("conversation_id", "=", convId)
      .where("status", "=", "running")
      .execute();
    expect(running).toHaveLength(1);
    const run = running[0] as (typeof running)[number];
    const jobId = run.job_id ?? runJobId(convId, Number(run.trigger_seq));
    const processedBy = await redis.hget(`bull:cap-kernel-runs:${jobId}`, "pb");
    const victim = h.replicas.find((r) => processedBy?.endsWith(`-${r.pid}`));
    expect(victim, `processedBy=${processedBy}`).toBeDefined();
    const victimIndex = (victim as { index: 0 | 1 }).index;
    const survivor: 0 | 1 = victimIndex === 0 ? 1 : 0;
    expect(await redis.exists(`capk:sandbox:${deviceId}`)).toBe(1);
    const killedAt = Date.now();
    await h.kill(victimIndex);

    // The survivor must report a possibly dispatched command without running it again.
    const r4 = await finished(convId, 5, 60_000);
    expect(r4.evs[0]?.runId).toBe(run.id);
    expect(r4.result).toMatchObject({
      toolKey: "Bash",
      isError: true,
      recovery: "uncertain",
      content:
        "This command may have run. Its outcome is unknown. Do not repeat it without checking.",
    });
    expect(ofType(r4.evs, "tool_call_started")).toHaveLength(1);
    const takeoverMs = Date.now() - killedAt;

    // the next call on the survivor runs at once (shared lease) in the same container
    await send(survivor, convId, "Bash", {
      description: "Test step",
      command:
        "cat /workspace/out/summary.txt && ls /workspace && echo leftover=$(pgrep -fc '^sleep 300' || true)",
    });
    const r4b = await finished(convId, 6, 150_000);
    const reuseMs = Date.now() - killedAt;
    expect(r4b.result.isError, r4b.result.content).toBe(false);
    expect(r4b.result.content).not.toContain(SANDBOX_STARTED_NOTICE);
    expect(r4b.result.content).not.toContain(SANDBOX_RESTARTED_NOTICE);
    expect(r4b.result.content.startsWith(`${TOTAL}\n`)).toBe(true);
    expect(r4b.result.content).toContain("step4-started");
    expect(r4b.result.content).toContain("attachments");
    // the dead replica's sleep 300 still runs beside it: its lease has not expired yet
    expect(r4b.result.content).toContain("leftover=1");
    expect(r4b.result.content).not.toContain("step4-finished");
    expect(reuseMs).toBeLessThan(SANDBOX_LOCK_TTL_MS);
    // after the dead replica's lease expired, the next acquirer kills its command by its tag
    await new Promise((r) =>
      setTimeout(r, Math.max(0, killedAt + SANDBOX_LOCK_TTL_MS + 2000 - Date.now())),
    );
    await send(survivor, convId, "Bash", {
      description: "Test step",
      command: "echo leftover=$(pgrep -fc '^sleep 300' || true)",
    });
    const r4c = await finished(convId, 7, 60_000);
    expect(r4c.result.isError, r4c.result.content).toBe(false);
    expect(r4c.result.content).toContain("leftover=0");
    const c4 = await containerOf(deviceId);
    expect(c4.Id).toBe(c2.Id);
    const row4 = await instanceRow(deviceId);
    expect(row4.status).toBe("running");
    expect(row4.handle).toEqual(row2.handle);

    // ---- 5. 空闲到期 → 维护任务休眠 → 下一次调用恢复 ----
    // suspendAfterIdleMinutes 最小 1 分钟：把 last_used_at 拨回 2 分钟前（PG 时钟），再立即触发扫描任务
    await sql`UPDATE capybara.device_instances SET last_used_at = now() - interval '2 minutes'
      WHERE device_id = ${deviceId}`.execute(raw);
    await maint.add(SANDBOX_SUSPEND_JOB, {}, { removeOnComplete: true });
    await waitFor(
      async () => (await instanceStatus(survivor, convPath)) === "suspended",
      60_000,
      "sandbox suspended",
      250,
    );
    expect((await containerOf(deviceId)).State.Running).toBe(false);

    await send(survivor, convId, "Read", { file_path: "/workspace/out/summary.txt" });
    const r5 = await finished(convId, 8);
    expect(r5.result.isError, r5.result.content).toBe(false);
    expect(r5.result.content).not.toContain(SANDBOX_STARTED_NOTICE);
    expect(r5.result.content).not.toContain(SANDBOX_RESTARTED_NOTICE);
    expect(r5.result.content).toContain(TOTAL);
    expect(await instanceStatus(survivor, convPath)).toBe("running");
    const c5 = await containerOf(deviceId);
    expect(c5.Id).toBe(c2.Id);
    expect(c5.State.Running).toBe(true);
    expect((await instanceRow(deviceId)).handle).toEqual(row2.handle);

    // one instance for the whole flow (unlike a restart: no restarted notice, same container id)
    const notices = ofType(await eventsOf(db, convId), "tool_result").filter((e) =>
      e.payload.content.includes(SANDBOX_STARTED_NOTICE),
    );
    expect(notices).toHaveLength(1);
    console.info(
      `[m5-segment2] takeover ${takeoverMs}ms after kill, sandbox reused ${reuseMs}ms after kill`,
    );
    // 运行结束后没有遗留的活动运行
    const active = await db
      .selectFrom("runs")
      .select("id")
      .where("status", "in", ["queued", "running", "waiting"])
      .execute();
    expect(active).toEqual([]);
  }, 420_000);
});
