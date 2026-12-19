import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  eventsOf,
  type FakeSlackServer,
  type KernelSchemaDb,
  kernelDb,
  TEST_PASSWORD as PW,
  signSlackWebhook,
  slackBlockAction,
  slackDmEvent,
  slackEventCallback,
  slackInteractiveForm,
  startFakeSlack,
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
 * Slack's channel on the real isolated tier (@capybara-hq/testing/isolation; plan P4.2, the
 * evidence 4.4b marks `channel@1` isolatable on, core#1519), webhook inbound (Events API Request
 * URL; Socket Mode is not part of this evidence): the packed plugin runs isolated on two replicas
 * under the seam's `channelFixture` admission (`channel@1` is not marked in the catalog yet), with
 * no full-access realm. The child has no network: the kernel's channel broker verifies Slack's
 * request signature before dispatch and places the bot token on `https://slack.com/api/…`, which
 * the net seam maps to an HTTPS front for the testing package's fake Slack. Covered: a signed
 * `event_callback` answered through the broker, the ack (HTTP 200) held until the kernel's enqueue
 * behind `onEvent` resolves and withheld (503) when it does not, a block action with no live card
 * token acknowledged without effect, and the webhook served by the surviving replica after the
 * other is killed (webhook inbound holds no gateway lease; the Socket Mode lease is not covered
 * here). The scripted model is imported by a super admin (a model provider runs in process). Needs
 * the dedicated Engine and guard state directory of .github/workflows/isolated-plugins.yml;
 * elsewhere it skips.
 */

const PLUGIN = "slack";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
const PUBLIC = "https://cap.example";
const HOOKS = "https://hooks.example.com";
const SIGNING_SECRET = "isolated-slack-signing-secret-2c7f";
/** Below the kernel's webhook deadline (10 s): the ack waits for it. */
const HOLD_MS = 3000;
/** Past the kernel's webhook deadline: the request ends unacked. */
const PAST_DEADLINE_MS = 12_000;
const ALL_ROLES = ["api", "worker", "gateway"];
const DM = "DUALICE";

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

describe.skipIf(!configured)("slack on the isolated tier (two replicas, webhook inbound)", () => {
  let stack: IsolationStack;
  let work: string;
  let slack: FakeSlackServer;
  let front: TlsFront;
  let harness: IsolatedDualReplica;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let admin: ReplicaClient;
  let base: string;
  let connId: string;
  let eventSeq = 0;
  let ts = 1_750_000_000;

  const repliesWith = (text: string) =>
    slack.messages.filter((m) => m.channel === DM && slack.finalText(m) === text);
  /** Web API calls the front forwarded for `method` under Slack's reviewed hostname. */
  const brokered = (method: string) =>
    front.requests.filter((r) => r.host === "slack.com" && r.path === `/api/${method}`);

  const signed = (body: string, contentType: string, secret = SIGNING_SECRET) => ({
    "content-type": contentType,
    ...signSlackWebhook(body, secret, Math.floor(Date.now() / 1000)),
  });
  const message = (text: string) =>
    JSON.stringify(
      slackEventCallback(slackDmEvent("UALICE", text, { ts: `${++ts}.000100` }), {
        teamId: "T1",
        eventId: `EvIsolated${++eventSeq}`,
      }),
    );
  /** Posts `body` to the webhook; a redelivery is signed again, as Slack does. */
  const postHook = (replica: IsolatedReplica, body: string, retry = 0, secret = SIGNING_SECRET) =>
    replica.request(`/channels/webhook/${connId}`, {
      method: "POST",
      headers: {
        ...signed(body, "application/json", secret),
        ...(retry > 0 && {
          "x-slack-retry-num": String(retry),
          "x-slack-retry-reason": "http_timeout",
        }),
      },
      body,
    });
  const dmConversation = async () =>
    (
      await db
        .selectFrom("channel_threads")
        .select("conversation_id")
        .where("connection_id", "=", connId)
        .where("chat_id", "=", DM)
        .executeTakeFirstOrThrow()
    ).conversation_id;
  const countEvents = async (conv: string, type: string) =>
    (await eventsOf(db, conv)).filter((e) => e.type === type).length;

  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "slack-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    slack = await startFakeSlack({ teamId: "T1", botUserId: "UBOT" });
    slack.users.set("UALICE", { id: "UALICE", teamId: "T1", name: "alice", displayName: "Alice" });
    const origin = new URL(slack.url).origin;
    front = await startTlsFront({ "slack.com": origin, "files.slack.com": origin });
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
        channels: { leaseTtlMs: 3000, scanIntervalMs: 300, webhookBaseUrl: HOOKS },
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
    await db
      .insertInto("identities")
      .values({ source: "slack:T1", external_id: "UALICE", account_id: adminId })
      .execute();
    const ch = await admin.call("POST", `${base}/channels`, {
      plugin: PLUGIN,
      name: "Acme Slack",
      agentId: (ag.json.agent as { id: string }).id,
      inboundMode: "webhook",
      config: { botToken: slack.botToken, signingSecret: SIGNING_SECRET },
      processDisplay: "off",
    });
    expect(ch.status, ch.body).toBe(201);
    expect(ch.json.channel).toMatchObject({ plugin: PLUGIN, tenantId: "T1", botUserId: "UBOT" });
    expect((ch.json.channel as { webhookUrl?: string }).webhookUrl).toBe(
      `${HOOKS}/channels/webhook/${(ch.json.channel as { id: string }).id}`,
    );
    connId = (ch.json.channel as { id: string }).id;
  });

  afterAll(async () => {
    await raw?.destroy();
    await harness?.stop();
    await front?.close();
    await slack?.stop();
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
    // verify (auth.test) reached the fake through the broker under the reviewed hostname
    expect(brokered("auth.test").length).toBeGreaterThan(0);
  });

  it("answers a signed event through the brokered Web API; a retry runs nothing twice", async () => {
    const [, r1] = harness.replicas;
    const body = message("echo:hello isolated slack");
    const first = await postHook(r1, body);
    expect(first.status).toBe(200);
    await first.text();
    await waitFor(async () => repliesWith("hello isolated slack")[0], 30_000, "reply");
    expect(brokered("chat.postMessage").length).toBeGreaterThan(0);
    // Slack's retry of the same event: acked, not run again
    const again = await postHook(r1, body, 1);
    expect(again.status).toBe(200);
    await again.text();
    // a forged signature is refused by the host before the plugin sees the request
    const forged = await postHook(r1, message("echo:forged"), 0, "not-the-secret");
    expect(forged.status).toBe(401);
    await forged.text();
    await expect(r1.expectIsolated(PLUGIN)).resolves.toBeUndefined();
  });

  it("acks an event only after onEvent's enqueue resolves, and withholds the ack when it cannot", async () => {
    const [r0, r1] = harness.replicas;
    // Hold every Redis write (the inbound dedupe and enqueue onEvent awaits): the 200 waits for it
    const held = message("echo:held ack");
    await redisCommand(harness.redisUrl, ["CLIENT", "PAUSE", String(HOLD_MS), "WRITE"]);
    const pausedAt = performance.now();
    const answer = await postHook(r1, held);
    const elapsed = performance.now() - pausedAt;
    expect(answer.status).toBe(200);
    await answer.text();
    expect(elapsed).toBeGreaterThanOrEqual(HOLD_MS - 250);
    await waitFor(async () => repliesWith("held ack")[0], 30_000, "reply after the held ack");

    // Past the request deadline the kernel answers 503 (Slack retries), never 200
    const late = message("echo:past the deadline");
    await redisCommand(harness.redisUrl, ["CLIENT", "PAUSE", String(PAST_DEADLINE_MS), "WRITE"]);
    const unacked = await postHook(r0, late);
    const unackedBody = await unacked.text();
    expect(unacked.status, unackedBody).toBe(503);
    expect(unackedBody).toContain("channel.webhook_retry");
    let retry = 0;
    await waitFor(
      async () => {
        const again = await postHook(r1, late, ++retry);
        await again.text();
        return again.status === 200 || undefined;
      },
      60_000,
      "the retry acked once writes resume",
      500,
    );
    await waitFor(async () => repliesWith("past the deadline")[0], 30_000, "reply after retry");

    // Barrier: a later event in the same DM; once it is answered, a duplicate would show
    const barrier = await postHook(r1, message("echo:barrier"));
    expect(barrier.status).toBe(200);
    await barrier.text();
    await waitFor(async () => repliesWith("barrier")[0], 30_000, "barrier reply");
    const conv = await dmConversation();
    await waitFor(
      async () => (await countEvents(conv, "run_finished")) === 4 || undefined,
      30_000,
      "four runs finished",
    );
    expect(await countEvents(conv, "user_message")).toBe(4);
    expect(repliesWith("hello isolated slack")).toHaveLength(1);
    expect(repliesWith("held ack")).toHaveLength(1);
    expect(repliesWith("past the deadline")).toHaveLength(1);
  });

  it("acknowledges a block action with no live card token without effect", async () => {
    const [, r1] = harness.replicas;
    const conv = await dmConversation();
    const runsBefore = await countEvents(conv, "run_started");
    const [reply] = repliesWith("hello isolated slack");
    if (!reply) throw new Error("no earlier reply to press a button on");
    const form = slackInteractiveForm(
      slackBlockAction({ id: "UALICE", teamId: "T1", name: "alice" }, reply, {
        actionId: "cap_a_forged",
        value: "forged",
      }),
    );
    const press = await r1.request(`/channels/webhook/${connId}`, {
      method: "POST",
      headers: signed(form, "application/x-www-form-urlencoded"),
      body: form,
    });
    expect(press.status).toBe(200);
    await press.text();
    // Barrier: a later event is answered, so the action has been handled
    const barrier = await postHook(r1, message("echo:after press"));
    expect(barrier.status).toBe(200);
    await barrier.text();
    await waitFor(async () => repliesWith("after press")[0], 30_000, "barrier reply");
    expect(await countEvents(conv, "run_started")).toBe(runsBefore + 1);
    expect(await db.selectFrom("approvals").select("id").execute()).toEqual([]);
  });

  it("keeps serving the webhook isolated on the surviving replica", async () => {
    const [r0, r1] = harness.replicas;
    await r0.kill();
    const res = await postHook(r1, message("echo:after a replica stopped"));
    expect(res.status).toBe(200);
    await res.text();
    await waitFor(
      async () => repliesWith("after a replica stopped")[0],
      30_000,
      "reply from the surviving replica",
    );
    await expect(r1.expectIsolated(PLUGIN)).resolves.toBeUndefined();
  });

  it("never returns the bot token or the signing secret", () => {
    const seen = admin.bodies.join("\n");
    for (const canary of [slack.botToken, SIGNING_SECRET]) expect(seen).not.toContain(canary);
  });
});
