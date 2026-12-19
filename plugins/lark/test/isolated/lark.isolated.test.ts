import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  type FakeLarkServer,
  type KernelSchemaDb,
  kernelDb,
  larkMessageEvent,
  TEST_PASSWORD as PW,
  pidOwningLocalPort,
  startFakeLark,
  waitFor,
} from "@capybara-hq/testing";
import {
  type IsolatedDualReplica,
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
  startTlsFront,
  type TlsFront,
} from "./isolated-channel.js";

const PLUGIN = "lark";
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FAKE_DIR = fileURLToPath(
  new URL("../../node_modules/@capybara-hq/plugin-model-fake/", import.meta.url),
);
const PUBLIC = "https://cap.example";
const HOOKS = "https://hooks.example.com";
const ALL_ROLES = ["api", "worker", "gateway"];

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

describe.skipIf(!configured)("lark on the isolated tier (two replicas, webhook and WSS)", () => {
  let stack: IsolationStack;
  let work: string;
  let lark: FakeLarkServer;
  let front: TlsFront;
  let harness: IsolatedDualReplica;
  let raw: ReturnType<typeof createDb>;
  let db: KernelSchemaDb;
  let admin: ReplicaClient;
  let base: string;
  let connId: string;
  const replies = (text: string) =>
    lark.messages.filter((m) => lark.cardText(lark.finalCard(m)) === text);
  const event = (messageId: string, text: string) =>
    larkMessageEvent({
      messageId,
      tenantKey: "t1",
      openId: "ou_alice",
      chatId: "oc_dm",
      chatType: "p2p",
      text: `echo:${text}`,
    });
  beforeAll(async () => {
    stack = await startIsolationStack({
      engineSocket: engineSocket as string,
      stateDir: stateDir as string,
    });
    work = await mkdtemp(join(tmpdir(), "lark-isolated-"));
    const archive = (await packPluginArchive(PLUGIN_DIR, work)).file;
    lark = await startFakeLark({ tenantKey: "t1", botOpenId: "ou_bot" });
    front = await startTlsFront({
      "open.larksuite.com": lark.url,
      "msg-frontier.larksuite.com": lark.url,
    });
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
      .values({ source: "lark:t1", external_id: "ou_alice", account_id: adminId })
      .execute();
    const ch = await admin.call("POST", `${base}/channels`, {
      plugin: PLUGIN,
      name: "Acme Lark",
      agentId: (ag.json.agent as { id: string }).id,
      inboundMode: "webhook",
      config: {
        appId: lark.appId,
        appSecret: lark.appSecret,
        verificationToken: "verification-token",
      },
      processDisplay: "off",
    });
    expect(ch.status, ch.body).toBe(201);
    expect(ch.json.channel).toMatchObject({ plugin: PLUGIN, tenantId: "t1", botUserId: "ou_bot" });
    expect((ch.json.channel as { webhookUrl?: string }).webhookUrl).toBe(
      `${HOOKS}/channels/webhook/${(ch.json.channel as { id: string }).id}`,
    );
    connId = (ch.json.channel as { id: string }).id;
  });

  afterAll(async () => {
    await raw?.destroy();
    await harness?.stop();
    await front?.close();
    await lark?.stop();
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
  it("deduplicates webhook and long-connection events through a gateway takeover", async () => {
    const [first] = harness.replicas;
    const body = JSON.stringify(event("om_hook", "webhook"));
    for (let i = 0; i < 2; i++) {
      const response = await first.request(`/channels/webhook/${connId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    await waitFor(async () => replies("webhook")[0], 30000, "webhook reply");
    const change = await admin.call("PATCH", `${base}/channels/${connId}`, {
      inboundMode: "long_connection",
    });
    expect(change.status, change.body).toBe(200);
    const pids = harness.replicas.map((r) => r.pid);
    const owner = await waitFor(
      async () => {
        const ports = front.inflightPeerPorts(/^\/ws\//);
        if (lark.openSockets() === 1 && ports.length === 1 && ports[0])
          return pidOwningLocalPort(ports[0], pids);
      },
      30000,
      "gateway owner",
    );
    expect((await lark.waitForAck(lark.pushEvent(JSON.parse(body)))).code).toBe(200);
    const original = event("om_takeover", "takeover");
    expect((await lark.waitForAck(lark.pushEvent(original))).code).toBe(200);
    await waitFor(async () => replies("takeover")[0], 30000, "initial reply");
    const holder = harness.replicas.find((r) => r.pid === owner);
    if (!holder) throw new Error("Missing holder");
    await holder.kill();
    await waitFor(
      async () => (lark.connectionsOpened() > 1 && lark.openSockets() === 1) || undefined,
      30000,
      "gateway takeover",
    );
    expect((await lark.waitForAck(lark.pushEvent(original))).code).toBe(200);
    expect((await lark.waitForAck(lark.pushEvent(event("om_after", "after")))).code).toBe(200);
    await waitFor(async () => replies("after")[0], 30000, "survivor reply");
    expect(replies("takeover")).toHaveLength(1);
    expect(replies("webhook")).toHaveLength(1);
    expect(lark.maxConcurrentSockets()).toBe(1);
    expect(JSON.stringify(await db.selectFrom("audit_events").selectAll().execute())).not.toMatch(
      /CANARY-|device_id=dev_1/,
    );
    expect(
      front.requests.filter((request) => request.path === "/callback/ws/endpoint").length,
    ).toBeGreaterThanOrEqual(2);
  });
});
