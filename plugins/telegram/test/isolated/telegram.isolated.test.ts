import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  eventsOf,
  type FakeTelegramBot,
  type FakeTelegramMessage,
  type FakeTelegramServer,
  type KernelSchemaDb,
  kernelDb,
  TEST_PASSWORD as PW,
  pidOwningLocalPort,
  startFakeTelegram,
  type TgUser,
  telegramCallback,
  telegramPrivateMessage,
  telegramWebhookHeaders,
  waitFor,
} from "@capybara-hq/testing";
import {
  type IsolatedDualReplica,
  type IsolatedReplica,
  type IsolationStack,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  importModelFake,
  modelFakeArchive,
  ReplicaClient,
  redisCommand,
  startTlsFront,
  type TlsFront,
} from "./isolated-channel.js";

/**
 * Telegram on the real isolated tier (@capybara-hq/testing/isolation; plan P4.2, the evidence
 * 4.4b marks `channel@1` isolatable on, core#1519): the packed plugin runs isolated on two
 * replicas under the seam's `channelFixture` admission (`channel@1` is not marked in the catalog
 * yet), with no full-access realm. The child has no network: every Bot API call (verify, getMe,
 * sendMessage, answerCallbackQuery, getUpdates) is the kernel's channel broker placing the bot
 * token on `https://api.telegram.org`, which the net seam maps to an HTTPS front for the testing
 * package's fake Bot API. Covered: webhook inbound answered through the broker, the ack (HTTP 200)
 * held until the kernel's enqueue behind `onEvent` resolves and withheld (503) when it does not,
 * a callback with no live card token acknowledged without effect, and long polling held by one
 * gateway lease across both replicas and taken over when its holder is killed. The scripted model
 * is imported by a super admin (a model provider runs in process). Needs the dedicated Engine and
 * guard state directory of .github/workflows/isolated-plugins.yml; elsewhere it skips.
 */

const PLUGIN = "telegram";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
const PUBLIC = "https://cap.example";
const HOOKS = "https://hooks.example.com";
const WEBHOOK_SECRET = "isolated-telegram-webhook-secret-4e1a";
const LEASE_TTL_MS = 3000;
/** Below the kernel's webhook deadline (10 s): the ack waits for it. */
const HOLD_MS = 3000;
/** Past the kernel's webhook deadline: the request ends unacked. */
const PAST_DEADLINE_MS = 12_000;
const ALL_ROLES = ["api", "worker", "gateway"];

const HOOK_BOT: FakeTelegramBot = {
  token: "111111:isolated-hook-bot",
  id: 111111,
  username: "capy_hook_bot",
};
const POLL_BOT: FakeTelegramBot = {
  token: "222222:isolated-poll-bot",
  id: 222222,
  username: "capy_poll_bot",
};
const ALICE: TgUser = { id: 7301, first_name: "Alice" };
/**
 * The polling bot talks to Bob, never in Alice's chat: the fake numbers a bot's messages per bot
 * and chat and records no bot on them, so two bots in one chat share message ids and an edit by
 * one would read as the final text of the other's message.
 */
const BOB: TgUser = { id: 7302, first_name: "Bob" };

const engineSocket = process.env.CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET;
const stateDir = process.env.CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY;
const configured = engineSocket !== undefined && stateDir !== undefined;

describe.runIf(process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" && !configured)(
  "the isolated tier is required",
  () => {
    it("is configured", () => {
      throw new Error(
        "CAPYBARA_TEST_REQUIRE_ISOLATION=1 but CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET or _STATE_DIRECTORY is unset",
      );
    });
  },
);

describe.skipIf(!configured)("telegram on the isolated tier (two replicas)", () => {
  let stack: IsolationStack;
  let work: string;
  let tg: FakeTelegramServer;
  let front: TlsFront;
  let harness: IsolatedDualReplica;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let admin: ReplicaClient;
  let base: string;
  let agentId: string;
  let hookConn: string;
  let updateId = 900_000_000;

  const finalText = (m: FakeTelegramMessage) =>
    tg.edits.findLast((e) => e.chatId === m.chatId && e.messageId === m.messageId)?.text ?? m.text;
  const repliesWith = (text: string, chat: TgUser = ALICE) =>
    tg.messages.filter((m) => m.chatId === chat.id && finalText(m) === text);
  /** Bot API calls the front forwarded for `method` with `bot`'s token (case-insensitive). */
  const brokered = (bot: FakeTelegramBot, method: string) =>
    front.requests.filter(
      (r) =>
        r.host === "api.telegram.org" &&
        r.path.toLowerCase() === `/bot${bot.token}/${method}`.toLowerCase(),
    );

  const hookUpdate = (extra: Record<string, unknown>) =>
    JSON.stringify({ update_id: ++updateId, ...extra });
  const postHook = (replica: IsolatedReplica, body: string, secret = WEBHOOK_SECRET) =>
    replica.request(`/channels/webhook/${hookConn}`, {
      method: "POST",
      headers: telegramWebhookHeaders(secret),
      body,
    });
  const hookConversation = async () =>
    (
      await db
        .selectFrom("channel_threads")
        .select("conversation_id")
        .where("connection_id", "=", hookConn)
        .where("chat_id", "=", String(ALICE.id))
        .executeTakeFirstOrThrow()
    ).conversation_id;
  const countEvents = async (conv: string, type: string) =>
    (await eventsOf(db, conv)).filter((e) => e.type === type).length;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "telegram-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    tg = await startFakeTelegram({ bots: [HOOK_BOT, POLL_BOT] });
    front = await startTlsFront({ "api.telegram.org": new URL(tg.url).origin });
    // throws unless both replicas serve the archive isolated (full access is never granted)
    harness = await startIsolatedDualReplica({
      stack,
      extensions: [archive],
      admission: { [PLUGIN]: { channelFixture: true } },
      net: { hosts: front.seamHosts(), ca: front.cert },
      roles: [ALL_ROLES, ALL_ROLES],
      config: {
        http: { publicUrl: PUBLIC },
        auth: { cookieSecure: false },
        channels: { leaseTtlMs: LEASE_TTL_MS, scanIntervalMs: 300, webhookBaseUrl: HOOKS },
        runtime: { jobLockMs: 2000, stalledIntervalMs: 1000 },
      },
    });
    raw = createDb(harness.db.adminUrl, 3);
    db = kernelDb(raw);
    const adminId = await createLocalAccount(db, "admin", "Admin", { superAdmin: true });
    const [r0, r1] = harness.replicas;
    admin = new ReplicaClient(r0);
    await admin.login("admin", PW);
    const org = await admin.call("POST", "/api/v1/orgs", { name: "Acme" });
    expect(org.status, org.body).toBe(201);
    const orgId = (org.json.org as { id: string }).id;
    base = `/api/v1/orgs/${orgId}`;
    const on = await admin.call("PUT", `${base}/extensions/${PLUGIN}`, { enabled: true });
    expect(on.status, on.body).toBe(200);
    await importModelFake(admin, orgId, await modelFakeArchive(MODEL_FAKE_DIR), [r0, r1]);
    const ag = await admin.call("POST", `${base}/agents`, {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: [],
      },
      visibility: "org",
    });
    expect(ag.status, ag.body).toBe(201);
    agentId = (ag.json.agent as { id: string }).id;
    // Alice's and Bob's Telegram users are bound to the admin (Telegram user ids are global)
    await db
      .insertInto("identities")
      .values(
        [ALICE, BOB].map((u) => ({
          source: "telegram:global",
          external_id: String(u.id),
          account_id: adminId,
        })),
      )
      .execute();
  });

  afterAll(async () => {
    await raw?.destroy();
    await harness?.stop();
    await front?.close();
    await tg?.close();
    await stack?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("runs isolated on both replicas under a grant with no full-access realm", async () => {
    for (const replica of harness.replicas) {
      expect(await replica.executionTier(PLUGIN)).toBe("isolated");
      await replica.expectIsolated(PLUGIN);
    }
    const grant = await db
      .selectFrom("extension_revision_grants")
      .select(["realms"])
      .where("plugin", "=", PLUGIN)
      .where("state", "in", ["approved", "partially_revoked"])
      .executeTakeFirstOrThrow();
    expect(grant.realms).toEqual({});
  });

  it("answers a webhook update through the brokered Bot API", async () => {
    const ch = await admin.call("POST", `${base}/channels`, {
      plugin: PLUGIN,
      name: "Acme Telegram webhook",
      agentId,
      inboundMode: "webhook",
      config: { botToken: HOOK_BOT.token, webhookSecret: WEBHOOK_SECRET },
      processDisplay: "off",
    });
    expect(ch.status, ch.body).toBe(201);
    expect(ch.json.channel).toMatchObject({
      plugin: PLUGIN,
      tenantId: `bot${HOOK_BOT.id}`,
      botUserId: String(HOOK_BOT.id),
    });
    hookConn = (ch.json.channel as { id: string }).id;
    // verify reached the fake through the broker under the reviewed hostname
    expect(brokered(HOOK_BOT, "getMe").length).toBeGreaterThan(0);
    tg.setWebhook(`${HOOKS}/channels/webhook/${hookConn}`, HOOK_BOT.token);

    const [, r1] = harness.replicas;
    const res = await postHook(
      r1,
      hookUpdate(telegramPrivateMessage(ALICE, "echo:hello isolated")),
    );
    expect(res.status).toBe(200);
    await res.text();
    await waitFor(async () => repliesWith("hello isolated")[0], 30_000, "reply");
    expect(brokered(HOOK_BOT, "sendMessage").length).toBeGreaterThan(0);

    // a forged secret is refused before the plugin runs
    const forged = await postHook(
      r1,
      hookUpdate(telegramPrivateMessage(ALICE, "echo:forged")),
      "not-the-secret",
    );
    expect(forged.status).toBe(401);
    await forged.text();
    await expect(r1.expectIsolated(PLUGIN)).resolves.toBeUndefined();
  });

  it("acks a webhook only after onEvent's enqueue resolves, and withholds the ack when it cannot", async () => {
    const [r0, r1] = harness.replicas;
    // Hold every Redis write (the inbound dedupe and enqueue onEvent awaits): the 200 waits for it
    const held = hookUpdate(telegramPrivateMessage(ALICE, "echo:held ack"));
    await redisCommand(harness.redisUrl, ["CLIENT", "PAUSE", String(HOLD_MS), "WRITE"]);
    const pausedAt = performance.now();
    const answer = await postHook(r1, held);
    const elapsed = performance.now() - pausedAt;
    expect(answer.status).toBe(200);
    await answer.text();
    expect(elapsed).toBeGreaterThanOrEqual(HOLD_MS - 250);
    await waitFor(async () => repliesWith("held ack")[0], 30_000, "reply after the held ack");

    // Past the request deadline the kernel answers 503 (Telegram redelivers), never 200
    const late = hookUpdate(telegramPrivateMessage(ALICE, "echo:past the deadline"));
    await redisCommand(harness.redisUrl, ["CLIENT", "PAUSE", String(PAST_DEADLINE_MS), "WRITE"]);
    const unacked = await postHook(r0, late);
    const unackedBody = await unacked.text();
    expect(unacked.status, unackedBody).toBe(503);
    expect(unackedBody).toContain("channel.webhook_retry");
    // Telegram redelivers the same update until it gets a 200 (each try is a real redelivery)
    await waitFor(
      async () => {
        const again = await postHook(r1, late);
        await again.text();
        return again.status === 200 || undefined;
      },
      60_000,
      "the redelivery acked once writes resume",
      500,
    );
    await waitFor(
      async () => repliesWith("past the deadline")[0],
      30_000,
      "reply after redelivery",
    );

    // Barrier: a later update in the same chat; once it is answered, a duplicate would show
    const barrier = await postHook(r1, hookUpdate(telegramPrivateMessage(ALICE, "echo:barrier")));
    expect(barrier.status).toBe(200);
    await barrier.text();
    await waitFor(async () => repliesWith("barrier")[0], 30_000, "barrier reply");
    const conv = await hookConversation();
    await waitFor(
      async () => (await countEvents(conv, "run_finished")) === 4 || undefined,
      30_000,
      "four runs finished",
    );
    expect(await countEvents(conv, "user_message")).toBe(4);
    expect(repliesWith("held ack")).toHaveLength(1);
    expect(repliesWith("past the deadline")).toHaveLength(1);
  });

  it("acknowledges a callback with no live card token without effect", async () => {
    const [, r1] = harness.replicas;
    const conv = await hookConversation();
    const runsBefore = await countEvents(conv, "run_started");
    const [reply] = repliesWith("hello isolated");
    if (!reply) throw new Error("no earlier reply to press a button on");
    const queryId = "cbq-isolated-forged-1";
    const press = await postHook(
      r1,
      hookUpdate(
        telegramCallback(ALICE, { chatId: ALICE.id, messageId: reply.messageId }, "cb:forged", {
          id: queryId,
        }),
      ),
    );
    expect(press.status).toBe(200);
    await press.text();
    // the spinner stops through the broker (answerCallbackQuery in the webhook operation)
    await waitFor(
      async () => tg.callbackAnswers.includes(queryId) || undefined,
      15_000,
      "callback answered",
    );
    expect(brokered(HOOK_BOT, "answerCallbackQuery").length).toBeGreaterThan(0);
    // Barrier: a later message is answered, so the callback has been handled
    const barrier = await postHook(
      r1,
      hookUpdate(telegramPrivateMessage(ALICE, "echo:after press")),
    );
    expect(barrier.status).toBe(200);
    await barrier.text();
    await waitFor(async () => repliesWith("after press")[0], 30_000, "barrier reply");
    expect(await countEvents(conv, "run_started")).toBe(runsBefore + 1);
    expect(await db.selectFrom("approvals").select("id").execute()).toEqual([]);
  });

  it("holds long polling on one replica and takes it over when that replica is killed", async () => {
    const ch = await admin.call("POST", `${base}/channels`, {
      plugin: PLUGIN,
      name: "Acme Telegram polling",
      agentId,
      config: { botToken: POLL_BOT.token },
      processDisplay: "off",
    });
    expect(ch.status, ch.body).toBe(201);
    await waitFor(
      async () => tg.activePollers(POLL_BOT.token) === 1 || undefined,
      30_000,
      "one poller",
    );
    expect(tg.maxConcurrentPollers(POLL_BOT.token)).toBe(1);
    tg.push(telegramPrivateMessage(BOB, "echo:polled"), POLL_BOT.token);
    await waitFor(async () => repliesWith("polled", BOB)[0], 30_000, "reply to a polled update");

    const polls = new RegExp(`^/bot${POLL_BOT.id}:[^/]+/getupdates`, "i");
    const pids = harness.replicas.map((r) => r.pid);
    const holderPid = await waitFor(
      async () => {
        const ports = front.inflightPeerPorts(polls);
        if (ports.length !== 1) return undefined;
        return pidOwningLocalPort(ports[0] as number, pids);
      },
      30_000,
      "the replica holding the poll",
      100,
    );
    const holder = harness.replicas.find((r) => r.pid === holderPid);
    const survivor = harness.replicas.find((r) => r.pid !== holderPid);
    if (!holder || !survivor) throw new Error("holder not found");

    await holder.kill();
    // pushed while no replica polls: Telegram keeps it until the next getUpdates
    tg.push(telegramPrivateMessage(BOB, "echo:after takeover"), POLL_BOT.token);
    await waitFor(
      async () => {
        const ports = front.inflightPeerPorts(polls);
        if (ports.length !== 1) return undefined;
        return (await pidOwningLocalPort(ports[0] as number, pids)) === survivor.pid || undefined;
      },
      LEASE_TTL_MS + 30_000,
      "the surviving replica polls",
      100,
    );
    await waitFor(
      async () => repliesWith("after takeover", BOB)[0],
      30_000,
      "reply after takeover",
    );
    await expect(survivor.expectIsolated(PLUGIN)).resolves.toBeUndefined();
    // the takeover never overlapped the old poll (no 409 conflict on either side)
    expect(tg.maxConcurrentPollers(POLL_BOT.token)).toBe(1);
    expect(repliesWith("polled", BOB)).toHaveLength(1);
    expect(repliesWith("after takeover", BOB)).toHaveLength(1);
  });

  it("never returns a bot token or the webhook secret", () => {
    const seen = admin.bodies.join("\n");
    for (const canary of [HOOK_BOT.token, POLL_BOT.token, WEBHOOK_SECRET]) {
      expect(seen).not.toContain(canary);
    }
  });
});
