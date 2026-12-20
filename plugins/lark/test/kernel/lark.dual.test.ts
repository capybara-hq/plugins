import { fileURLToPath } from "node:url";
import {
  cardRecorded,
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  type FakeChannelServer,
  type FakeLarkMessage,
  type FakeLarkServer,
  fakeExtensionEntry,
  findLarkButton,
  type Harness,
  type KernelSchemaDb,
  kernelDb,
  larkCardAction,
  larkMessageEvent,
  TEST_PASSWORD as PW,
  sleep,
  startFakeChannelServer,
  startFakeLark,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  waitFor,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loginAppGrant } from "./login-app-grant.js";

/** The plugin's directory: extensions named by package resolve from here. */
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
/** The scripted model provider (a devDependency) that drives the agent runs. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";

/**
 * 官方 Lark 插件（`plugins/lark`，按路径加载，内核不依赖插件包）接内核的双副本验收：插件连假 Lark
 * （OpenAPI + 按 SDK protobuf 帧格式实现的长连接，插件用的是真实的 SDK `WSClient`），走一遍：
 *  1. 建 Lark 渠道连接（verify：租户 = tenant_key，机器人 = bot open_id）；只有一个副本连上长连接；
 *  2. 未绑定的人私聊 → 绑定卡片（链接按钮）→ 网页上确认绑定（身份源键 `lark:<tenant_key>`）；
 *  3. 私聊流式回复：发卡片草稿、PATCH 更新、以完整文本定稿；
 *  4. The group thread gets a review link. Web approval updates it and resumes the run.
 *  5. 每个推送的事件都被确认（code 200，内核收下后才确认）。
 * 写工具来自 fake-im 测试插件（默认策略 ask）。
 */

const LARK = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const FAKE_IM = fakeExtensionEntry("fake-im");
const PUBLIC = "https://cap.example";
const LONG = "Streaming replies reach Lark as a card that keeps growing until it is final. ".repeat(
  2,
);

let pgc: TestContainer;
let rdc: TestContainer;
let lark: FakeLarkServer;
let im: FakeChannelServer;
let h: Harness | undefined;
const cleanups: (() => Promise<unknown> | unknown)[] = [];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  lark = await startFakeLark({ tenantKey: "t1", botOpenId: "ou_bot", botName: "Capybara" });
  im = await startFakeChannelServer();
}, 120_000);

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await h?.stop();
  h = undefined;
});

afterAll(async () => {
  await Promise.all([lark?.stop(), im?.stop()]);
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
const finalText = (m: FakeLarkMessage) => lark.cardText(lark.finalCard(m));

describe("Lark 插件接内核（双副本）", () => {
  it("binds, streams, refuses inline approval and updates the thread after web approval", async () => {
    h = await createDualReplicaHarness({
      sourceFixtureGrant: loginAppGrant(LARK),
      channelFixture: {
        plugin: "lark",
        version: loginAppGrant(LARK).version,
        entry: LARK,
        origin: lark.url,
      },
      resolveFrom: PLUGIN_DIR,
      extensions: [MODEL_FAKE, FAKE_IM, LARK],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      extensionConfig: {
        "fake-im": {
          platformUrl: im.url,
          tenant: "t1",
          clientId: "cli_login",
          clientSecret: "login-secret-5f6e7d",
        },
        lark: { apiUrl: lark.url },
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

    // ================= 1. 启用插件、建 agent 与 Lark 渠道连接 =================
    const book = im.book("acme-lark");
    for (const [plugin, body] of [
      ["model-fake", { enabled: true }],
      ["fake-im", { enabled: true }],
      ["lark", { enabled: true }],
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
      plugin: "lark",
      name: "Acme Lark",
      agentId: (ag.json.agent as { id: string }).id,
      config: { appId: lark.appId, appSecret: lark.appSecret },
    });
    expect(ch.status, JSON.stringify(ch.json)).toBe(201);
    expect(ch.json.channel).toMatchObject({ plugin: "lark", tenantId: "t1", botUserId: "ou_bot" });
    expect(JSON.stringify(ch.json)).not.toContain(lark.appSecret);
    await waitFor(async () => lark.openSockets() === 1 || undefined, 15_000, "long connection");
    await sleep(1000);
    expect(lark.maxConcurrentSockets()).toBe(1);

    lark.users.set("ou_alice", { openId: "ou_alice", name: "Alice" });
    const pushed: string[] = [];
    const push = (id: string) => {
      pushed.push(id);
      return id;
    };
    const postedTo = (chat: string) => lark.messages.filter((m) => m.chatId === chat);
    const dm = (text: string, messageId: string) =>
      larkMessageEvent({
        openId: "ou_alice",
        chatId: "oc_dm_alice",
        chatType: "p2p",
        text,
        messageId,
      });

    // ================= 2. 未绑定 → 绑定卡片（链接按钮）→ 网页确认 =================
    const channelId = (ch.json.channel as { id: string }).id;
    const status = async () =>
      (await call(ownerJar, "GET", `${base}/channels/${channelId}`)).json.channel;
    const poisoned = push(
      lark.pushEvent(dm("do not store this body " + lark.appSecret, "om_poison")),
    );
    expect((await lark.waitForAck(poisoned)).code).toBe(200);
    expect(await status()).toMatchObject({
      hasError: true,
      consumedEvents: {
        count: 1,
        lastSeen: expect.any(String),
        reason: "event_refused_secret_echo",
        degraded: true,
      },
    });
    const stored = await db
      .selectFrom("channel_connections")
      .select("consumed_events")
      .where("id", "=", channelId)
      .executeTakeFirstOrThrow();
    expect(stored.consumed_events).toMatchObject({
      history: [
        { messageId: poisoned, reason: "event_refused_secret_echo", time: expect.any(String) },
      ],
    });
    expect(JSON.stringify(stored)).not.toMatch(/do not store this body/);
    expect(JSON.stringify(stored)).not.toContain(lark.appSecret);
    expect(lark.connectionsOpened()).toBe(1);
    await lark.waitForAck(push(lark.pushEvent(dm("hello", "om_dm_1"))));
    expect(await status()).toMatchObject({
      hasError: false,
      consumedEvents: { count: 1, degraded: false },
    });
    const bindMsg = await waitFor(async () => postedTo("oc_dm_alice")[0], 15_000, "bind card");
    expect(finalText(bindMsg)).toContain(
      "Please link your Capybara account before chatting with me.",
    );
    const bindBtn = findLarkButton(bindMsg.card, (b) => b.url !== undefined);
    expect(bindBtn?.url?.startsWith(`${PUBLIC}/bind/cap_bind_`)).toBe(true);
    const token = (bindBtn?.url ?? "").slice(`${PUBLIC}/bind/`.length);
    expect((await call(aliceJar, "POST", `/api/v1/bind/${token}`)).status).toBe(200);
    const identity = await db
      .selectFrom("identities")
      .select(["account_id", "source"])
      .where("external_id", "=", "ou_alice")
      .executeTakeFirstOrThrow();
    expect(identity).toEqual({ account_id: aliceId, source: "lark:t1" });

    // ================= 3. DM: the run's native progress card, edited in place, + the answer =================
    const before = postedTo("oc_dm_alice").length;
    await lark.waitForAck(push(lark.pushEvent(dm(`slow:120:${LONG}`, "om_dm_2"))));
    const progress = await waitFor(
      async () => postedTo("oc_dm_alice").slice(before)[0],
      20_000,
      "progress card",
    );
    expect(progress.msgType).toBe("interactive");
    const head = (card: unknown) =>
      (card as { header?: { template?: string; title?: { content?: string } } }).header;
    expect(head(progress.card)?.title?.content).toBeTruthy();
    // the answer is a new message, sent whole (edits do not notify)
    // 插件去 @ 时去掉入站文本首尾的空白，所以 model-fake 回显的文本没有末尾空格
    const answer = await waitFor(
      async () =>
        postedTo("oc_dm_alice")
          .slice(before)
          .find((m) => finalText(m) === LONG.trimEnd()),
      30_000,
      "answer",
    );
    expect(answer.messageId).not.toBe(progress.messageId);
    // the progress card ends edited down to its finished form (green head) with the web link
    await waitFor(
      async () => head(lark.finalCard(progress))?.template === "green" || undefined,
      20_000,
      "progress card finished",
    );
    expect(
      findLarkButton(lark.finalCard(progress), (b) => b.url?.startsWith(PUBLIC) === true),
    ).toBeDefined();
    await sleep(500);
    expect(postedTo("oc_dm_alice").slice(before)).toHaveLength(2);

    // The group thread carries a review link. Only the signed-in requester can approve.
    const tool = 'tool:plugin__fake-im__post_announcement:{"text":"Office closed on Friday"}';
    await lark.waitForAck(
      push(
        lark.pushEvent(
          larkMessageEvent({
            openId: "ou_alice",
            chatId: "oc_ops",
            chatType: "group",
            text: `@_user_1 ${tool}`,
            messageId: "om_mention_1",
            mentions: [{ key: "@_user_1", openId: "ou_bot", name: "Capybara" }],
          }),
        ),
      ),
    );
    const reviewButton = (m: FakeLarkMessage) =>
      findLarkButton(m.card, (b) => !!b.url && new URL(b.url).searchParams.has("approval"));
    const cardMsg = await waitFor(
      async () => postedTo("oc_ops").find((m) => reviewButton(m)),
      20_000,
      "approval review link",
    );
    expect(cardMsg).toMatchObject({ rootId: "om_mention_1", replyInThread: true });
    expect(lark.cardText(cardMsg.card)).toContain("Approval required");
    expect(JSON.stringify(cardMsg)).not.toContain("Office closed on Friday");
    expect(findLarkButton(cardMsg.card, (b) => b.value !== undefined)).toBeUndefined();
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
      text: "Approve once",
      value: { cap: JSON.stringify(["a", "g", approvalId, "approve", "once"]) },
    };
    const beforeAlice = postedTo("oc_ops").length;
    const click = await lark.waitForAck(
      push(
        lark.pushEvent(larkCardAction({ openId: "ou_alice", tenantKey: "t1" }, cardMsg, approve)),
      ),
    );
    expect(click.code).toBe(200);
    const denied = await waitFor(
      async () =>
        postedTo("oc_ops")
          .slice(beforeAlice)
          .find((m) => finalText(m).includes("You can't handle this request.")),
      15_000,
      "inline approval refused",
    );
    expect(denied).toMatchObject({ rootId: "om_mention_1", replyInThread: true });
    expect(await approval()).toEqual({ status: "pending", decided_by: null });
    expect(im.posts).toEqual([]);
    const decision = await call(aliceJar, "POST", `${path}/decision`, { decision: "approve" });
    expect(decision.status).toBe(200);
    await waitFor(
      async () => finalText(cardMsg).includes("Approved") || undefined,
      20_000,
      "card updated to approved",
    );
    expect(findLarkButton(lark.finalCard(cardMsg), (b) => b.value !== undefined)).toBe(undefined);
    expect(await approval()).toEqual({ status: "approved", decided_by: aliceId });
    const finalReply = await waitFor(
      async () =>
        postedTo("oc_ops").find(
          (m) => finalText(m) === "Tool result: Announcement posted (post_1).",
        ),
      20_000,
      "final reply in the thread",
    );
    expect(finalReply).toMatchObject({ rootId: "om_mention_1", replyInThread: true });
    expect(im.posts).toHaveLength(1);

    // ================= 5. 每个事件都已确认 =================
    for (const id of pushed) {
      expect(lark.acked(id), id).toBe(true);
      expect(lark.acks.find((a) => a.id === id)?.code, id).toBe(200);
    }
    expect(lark.maxConcurrentSockets()).toBe(1);
  }, 180_000);
});
