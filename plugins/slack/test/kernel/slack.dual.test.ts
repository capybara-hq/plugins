import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  cardRecorded,
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  type FakeChannelServer,
  type FakeSlackMessage,
  type FakeSlackServer,
  fakeExtensionEntry,
  findSlackButton,
  type Harness,
  type KernelSchemaDb,
  kernelDb,
  TEST_PASSWORD as PW,
  slackBlockAction,
  slackDmEvent,
  slackMentionEvent,
  sleep,
  startFakeChannelServer,
  startFakeSlack,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  waitFor,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/** The plugin's directory: extensions named by package resolve from here. */
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
/** The scripted model provider (a devDependency) that drives the agent runs. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";

/**
 * 官方 Slack 插件（`plugins/slack`，按路径加载，内核不依赖插件包）接内核的双副本验收：插件连假 Slack
 * （Web API + Socket Mode WebSocket），走一遍：
 *  1. 建 Slack 渠道连接（verify = auth.test：租户 = team id）；只有一个副本连上 Socket Mode；
 *  2. 未绑定的人私聊 → Block Kit 绑定卡片（链接按钮）→ 网页上确认绑定；
 *  3. DM: the run's native progress card (chat.postMessage, then chat.update in place) and the
 *     answer as a new message;
 *  4. The group thread gets a review link. Web approval updates it and resumes the run.
 *  5. 每个推送的信封都被确认（内核收下后才 ack）。
 * 写工具来自 fake-im 测试插件（默认策略 ask）。
 */

const SLACK = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const FAKE_IM = fakeExtensionEntry("fake-im");
const PUBLIC = "https://cap.example";
const LONG =
  "Streaming replies reach Slack as a draft that keeps growing until it is final. ".repeat(2);

let pgc: TestContainer;
let rdc: TestContainer;
let slack: FakeSlackServer;
let im: FakeChannelServer;
let h: Harness | undefined;
const cleanups: (() => Promise<unknown> | unknown)[] = [];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  slack = await startFakeSlack({ teamId: "T1", botUserId: "UBOT" });
  im = await startFakeChannelServer();
}, 120_000);

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await h?.stop();
  h = undefined;
});

afterAll(async () => {
  await Promise.all([slack?.stop(), im?.stop()]);
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

type Json = Record<string, unknown>;
type Jar = Map<string, string>;

function absorb(jar: Jar, res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const pair = c.split(";")[0] ?? "";
    const i = pair.indexOf("=");
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (value === "" || /max-age=0/i.test(c)) jar.delete(name);
    else jar.set(name, value);
  }
}
const cookieHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
const blocksText = (m: FakeSlackMessage) => JSON.stringify(slack.finalBlocks(m) ?? []);

describe("Slack 插件接内核（双副本）", () => {
  it("binds, streams, refuses inline approval and updates the thread after web approval", async () => {
    h = await createDualReplicaHarness({
      channelFixture: {
        plugin: "slack",
        entry: SLACK,
        version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
          .version,
        origin: new URL(slack.apiUrl).origin,
      },
      resolveFrom: PLUGIN_DIR,
      extensions: [MODEL_FAKE, FAKE_IM, SLACK],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      extensionConfig: {
        "fake-im": {
          platformUrl: im.url,
          tenant: "t1",
          clientId: "cli_login",
          clientSecret: "login-secret-5f6e7d",
        },
        slack: { apiUrl: slack.apiUrl },
      },
      config: {
        auth: { cookieSecure: false },
        http: { publicUrl: PUBLIC },
        channels: { leaseTtlMs: 3000, scanIntervalMs: 300 },
        runtime: { jobLockMs: 2000, stalledIntervalMs: 1000 },
      },
    });
    const harness = h;
    const raw = createDb(harness.dbUrl, 3);
    cleanups.push(() => raw.destroy());
    const db: KernelSchemaDb = kernelDb(raw);

    const call = async (jar: Jar, method: string, path: string, body?: unknown) => {
      const res = await harness.request(path, {
        method,
        redirect: "manual",
        headers: {
          "x-capybara-csrf": "1",
          ...(jar.size > 0 && { cookie: cookieHeader(jar) }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      absorb(jar, res);
      const text = await res.text();
      const isJson = res.headers.get("content-type")?.includes("json") === true && text !== "";
      return { status: res.status, json: (isJson ? JSON.parse(text) : {}) as Json };
    };

    const ownerJar: Jar = new Map();
    const aliceJar: Jar = new Map();
    await createLocalAccount(db, "owner", "O");
    expect(
      (await call(ownerJar, "POST", "/api/v1/auth/login", { login: "owner", password: PW })).status,
    ).toBe(200);
    const org = await call(ownerJar, "POST", "/api/v1/orgs", { name: "Acme" });
    const orgId = (org.json.org as { id: string }).id;
    const base = `/api/v1/orgs/${orgId}`;
    const inv = await call(ownerJar, "POST", `${base}/invitations`, { role: "member" });
    const accepted = await call(aliceJar, "POST", `/api/v1/invitations/${inv.json.token}/accept`, {
      login: "alice",
      password: PW,
      displayName: "Alice",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    const aliceId = (accepted.json.account as { id: string }).id;

    // ================= 1. 启用插件、建 agent 与 Slack 渠道连接 =================
    const book = im.book("acme-slack");
    for (const [plugin, body] of [
      ["model-fake", { enabled: true }],
      ["fake-im", { enabled: true }],
      ["slack", { enabled: true }],
    ] as const) {
      const en = await call(ownerJar, "PUT", `${base}/extensions/${plugin}`, body);
      expect(en.status, JSON.stringify(en.json)).toBe(200);
    }
    // the org's copy of fake-im's overridable directoryUrl points at its book
    const imCopy = await call(ownerJar, "PUT", `${base}/extensions/fake-im/overrides`, {
      values: { directoryUrl: book.url },
    });
    expect(imCopy.status, JSON.stringify(imCopy.json)).toBe(200);
    const ag = await call(ownerJar, "POST", `${base}/agents`, {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: [],
      },
      visibility: "org",
    });
    expect(ag.status, JSON.stringify(ag.json)).toBe(201);
    const ch = await call(ownerJar, "POST", `${base}/channels`, {
      plugin: "slack",
      name: "Acme Slack",
      agentId: (ag.json.agent as { id: string }).id,
      config: { appToken: slack.appToken, botToken: slack.botToken },
    });
    expect(ch.status, JSON.stringify(ch.json)).toBe(201);
    expect(ch.json.channel).toMatchObject({ plugin: "slack", tenantId: "T1", botUserId: "UBOT" });
    expect(JSON.stringify(ch.json)).not.toContain(slack.botToken);
    await waitFor(async () => slack.openSockets() === 1 || undefined, 15_000, "socket mode");
    await sleep(1000);
    expect(slack.maxConcurrentSockets()).toBe(1);

    slack.users.set("UALICE", {
      id: "UALICE",
      teamId: "T1",
      name: "alice",
      realName: "Alice",
      displayName: "Alice",
    });
    const pushed: string[] = [];
    const push = (env: string) => {
      pushed.push(env);
      return env;
    };
    const postedTo = (channel: string) => slack.messages.filter((m) => m.channel === channel);

    // ================= 2. 未绑定 → 绑定卡片（Block Kit 链接按钮）→ 网页确认 =================
    await slack.waitForAck(push(slack.pushEvent(slackDmEvent("UALICE", "hello", { ts: "100.1" }))));
    const bindMsg = await waitFor(async () => postedTo("DUALICE")[0], 15_000, "bind card");
    expect(bindMsg.text).toBe("Please link your Capybara account before chatting with me.");
    const bindBtn = findSlackButton(bindMsg.blocks, (b) => b.url !== undefined);
    expect(bindBtn?.url?.startsWith(`${PUBLIC}/bind/cap_bind_`)).toBe(true);
    const token = (bindBtn?.url ?? "").slice(`${PUBLIC}/bind/`.length);
    expect((await call(aliceJar, "POST", `/api/v1/bind/${token}`)).status).toBe(200);
    const identity = await db
      .selectFrom("identities")
      .select(["account_id", "source"])
      .where("external_id", "=", "UALICE")
      .executeTakeFirstOrThrow();
    expect(identity).toEqual({ account_id: aliceId, source: "slack:T1" });

    // ================= 3. DM: the run's native progress card, edited in place, + the answer =================
    const before = postedTo("DUALICE").length;
    await slack.waitForAck(
      push(slack.pushEvent(slackDmEvent("UALICE", `slow:120:${LONG}`, { ts: "100.2" }))),
    );
    const progress = await waitFor(
      async () => postedTo("DUALICE").slice(before)[0],
      20_000,
      "progress card",
    );
    expect(progress.blocks?.length).toBeGreaterThan(0);
    // the answer is a new message, sent whole (edits do not notify); 插件去 @ 时会去掉入站文本首尾的
    // 空白，所以 model-fake 回显的文本没有末尾空格
    const answer = await waitFor(
      async () =>
        postedTo("DUALICE")
          .slice(before)
          .find((m) => slack.finalText(m) === LONG.trimEnd()),
      30_000,
      "answer",
    );
    expect(answer.ts).not.toBe(progress.ts);
    // the progress card was edited in place and keeps its web link button
    await waitFor(
      async () => slack.updates.some((u) => u.ts === progress.ts) || undefined,
      20_000,
      "progress card edited",
    );
    expect(
      findSlackButton(slack.finalBlocks(progress), (b) => b.url?.startsWith(PUBLIC) === true),
    ).toBeDefined();
    await sleep(500);
    expect(postedTo("DUALICE").slice(before)).toHaveLength(2);

    // The group thread carries a review link. Only the signed-in requester can approve.
    const tool = 'tool:plugin__fake-im__post_announcement:{"text":"Office closed on Friday"}';
    await slack.waitForAck(
      push(
        slack.pushEvent(
          slackMentionEvent("UALICE", "UBOT", tool, { channel: "COPS", ts: "200.1" }),
        ),
      ),
    );
    const reviewButton = (m: FakeSlackMessage) =>
      findSlackButton(m.blocks, (b) => !!b.url && new URL(b.url).searchParams.has("approval"));
    const cardMsg = await waitFor(
      async () => postedTo("COPS").find((m) => reviewButton(m)),
      20_000,
      "approval review link",
    );
    expect(cardMsg.threadTs).toBe("200.1");
    expect(blocksText(cardMsg)).toContain("Approval required");
    expect(JSON.stringify(cardMsg)).not.toContain("Office closed on Friday");
    expect(
      findSlackButton(cardMsg.blocks, (b) => b.action_id.startsWith("cap_a_")),
    ).toBeUndefined();
    const link = new URL(reviewButton(cardMsg)?.url ?? "");
    expect(link.origin).toBe(PUBLIC);
    const approvalId = link.searchParams.get("approval");
    if (!approvalId) throw new Error("Missing approval ID");
    const path = `${base}/approvals/${approvalId}`;
    const review = await call(aliceJar, "GET", path);
    expect(review.status).toBe(200);
    expect(review.json.approval).toMatchObject({
      id: approvalId,
      status: "pending",
      requestedFor: aliceId,
      conversationPath: link.pathname,
      toolName: "plugin__fake-im__post_announcement",
      input: { text: "Office closed on Friday" },
    });
    const approval = () =>
      db
        .selectFrom("approvals")
        .select(["status", "decided_by"])
        .where("org_id", "=", orgId)
        .where("id", "=", approvalId)
        .executeTakeFirstOrThrow();
    expect(im.posts).toEqual([]);
    await cardRecorded(db, { kind: "approval" });
    // Simulate a click from a previously rendered inline card. The current card is link-only.
    const approve = {
      actionId: "cap_a_once",
      value: JSON.stringify(["a", approvalId, "approve", "once"]),
    };
    const beforeAlice = postedTo("COPS").length;
    await slack.waitForAck(
      push(
        slack.pushInteractive(
          slackBlockAction({ id: "UALICE", teamId: "T1", name: "alice" }, cardMsg, approve),
        ),
      ),
    );
    const denied = await waitFor(
      async () =>
        postedTo("COPS")
          .slice(beforeAlice)
          .find((m) => m.text.includes("You can't handle this request.")),
      15_000,
      "inline approval refused",
    );
    expect(denied.threadTs).toBe("200.1");
    expect(await approval()).toEqual({ status: "pending", decided_by: null });
    expect(im.posts).toEqual([]);
    const decision = await call(aliceJar, "POST", `${path}/decision`, { decision: "approve" });
    expect(decision.status).toBe(200);
    await waitFor(
      async () => blocksText(cardMsg).includes("Approved") || undefined,
      20_000,
      "card updated to approved",
    );
    expect(
      findSlackButton(slack.finalBlocks(cardMsg), (b) => b.action_id.startsWith("cap_a_")),
    ).toBe(undefined);
    expect(await approval()).toEqual({ status: "approved", decided_by: aliceId });
    const finalReply = await waitFor(
      async () =>
        postedTo("COPS").find(
          (m) => slack.finalText(m) === "Tool result: Announcement posted (post_1).",
        ),
      20_000,
      "final reply in the thread",
    );
    expect(finalReply.threadTs).toBe("200.1");
    expect(im.posts).toHaveLength(1);

    // ================= 5. 每个信封都已确认 =================
    for (const env of pushed) expect(slack.acked(env), env).toBe(true);
    expect(slack.maxConcurrentSockets()).toBe(1);
  }, 180_000);
});
