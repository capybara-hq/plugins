import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  eventsOf,
  type FakeLarkServer,
  type Harness,
  kernelDb,
  larkMessageEvent,
  pidOwningLocalPort,
  startFakeLark,
  TEST_PASSWORD,
  waitFor,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ACCEPTED_PATH, REPLAY_MESSAGE_ID } from "./fixtures/gated-lark.js";
import { loginAppGrant } from "./login-app-grant.js";

const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const LARK = fileURLToPath(new URL("./fixtures/gated-lark.ts", import.meta.url));
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";
const LEASE_TTL_MS = 3_000;
const SCAN_MS = 300;
// One lease lifetime, two scan rounds for membership and reassignment, and the
// same handshake and port-observation margin as the Slack gateway acceptance test.
const TAKEOVER_MS = LEASE_TTL_MS + 2 * SCAN_MS + 2_500;
const SECOND_APP_ID = "cli_b1b2c3d4e5f60718";
const SECOND_APP_SECRET = "fake-second-app-secret";
const TENANT = "t_gateway";
const USER_ID = "ou_alice";
const CHAT_ID = "oc_gateway";

const accepted: { pid: number; response: ServerResponse }[] = [];
let first: FakeLarkServer;
let second: FakeLarkServer;
let harness: Harness;
let extra: Awaited<ReturnType<Harness["startExtraReplica"]>>;

const platform = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (req.url === ACCEPTED_PATH) {
      accepted.push({ pid: Number(body), response: res });
      return;
    }

    // One REST API serves both apps. Route discovery separately so the two real
    // WSClients get sockets on distinct fake servers, each with its own peak counter.
    const useSecond =
      req.url === "/callback/ws/endpoint" && JSON.parse(body).AppID === SECOND_APP_ID;
    const headers = new Headers();
    for (const name of ["authorization", "content-type"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const upstream = await fetch(new URL(req.url ?? "/", (useSecond ? second : first).url), {
      method: req.method ?? "GET",
      headers,
      ...(body !== "" && { body }),
    });
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(await upstream.text());
  } catch {
    res.writeHead(502).end();
  }
});

beforeAll(async () => {
  first = await startFakeLark({
    tenantKey: TENANT,
    extraApps: [{ appId: SECOND_APP_ID, appSecret: SECOND_APP_SECRET }],
  });
  second = await startFakeLark({
    tenantKey: TENANT,
    appId: SECOND_APP_ID,
    appSecret: SECOND_APP_SECRET,
  });
  await once(platform.listen(0, "127.0.0.1"), "listening");
  const address = platform.address();
  if (!address || typeof address === "string") throw new Error("No fake platform port");
  harness = await createDualReplicaHarness({
    sourceFixtureGrant: loginAppGrant(LARK),
    resolveFrom: PLUGIN_DIR,
    extensions: [MODEL_FAKE, LARK],
    roles: [["api", "worker"], ["gateway"]],
    extensionConfig: { lark: { apiUrl: `http://127.0.0.1:${address.port}` } },
    config: {
      auth: { cookieSecure: false },
      channels: { leaseTtlMs: LEASE_TTL_MS, scanIntervalMs: SCAN_MS, shareSlack: 0 },
    },
  });
  extra = await harness.startExtraReplica(["gateway"]);
});

afterAll(async () => {
  for (const { response } of accepted) response.end();
  try {
    await harness?.stop();
  } finally {
    platform.close();
    platform.closeAllConnections();
    await Promise.all([first?.stop(), second?.stop()]);
  }
});

it("shares Lark sockets between gateways and acks redelivery only after the surviving gateway accepts it", async () => {
  const [apiWorker, gateway] = harness.replicas;
  const pids = [apiWorker.pid, gateway.pid, extra.pid];
  const holderOf = async (fake: FakeLarkServer) => {
    const [port, ...others] = fake.socketPeerPorts();
    return port === undefined || others.length > 0 ? undefined : pidOwningLocalPort(port, pids);
  };

  let cookie = "";
  const call = async <T>(method: string, path: string, body: unknown, status: number) => {
    const res = await harness.request(path, {
      method,
      headers: {
        "x-capybara-csrf": "1",
        "content-type": "application/json",
        ...(cookie && { cookie }),
      },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    expect(res.status, JSON.stringify(result)).toBe(status);
    if (path === "/api/v1/auth/login") {
      cookie = res.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    }
    return result as T;
  };

  const raw = createDb(harness.dbUrl, 3);
  const db = kernelDb(raw);
  try {
    const ownerId = await createLocalAccount(db, "owner", "Owner");
    await call("POST", "/api/v1/auth/login", { login: "owner", password: TEST_PASSWORD }, 200);
    const { org } = await call<{ org: { id: string } }>(
      "POST",
      "/api/v1/orgs",
      { name: "Gateway test" },
      201,
    );
    const base = `/api/v1/orgs/${org.id}`;
    await call("PUT", `${base}/extensions/model-fake`, { enabled: true }, 200);
    await call("PUT", `${base}/extensions/lark`, { enabled: true }, 200);
    const { agent } = await call<{ agent: { id: string } }>(
      "POST",
      `${base}/agents`,
      {
        definition: {
          name: "Echo",
          instructions: "Reply to the user.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: [],
        },
        visibility: "org",
      },
      201,
    );
    await db
      .insertInto("identities")
      .values({ source: `lark:${TENANT}`, external_id: USER_ID, account_id: ownerId })
      .execute();

    const createChannel = async (name: string, fake: FakeLarkServer) => {
      const { channel } = await call<{ channel: { id: string } }>(
        "POST",
        `${base}/channels`,
        {
          name,
          plugin: "lark",
          agentId: agent.id,
          config: { appId: fake.appId, appSecret: fake.appSecret },
          processDisplay: "off",
        },
        201,
      );
      return channel.id;
    };
    const connectionId = await createChannel("Lark A", first);
    await createChannel("Lark B", second);

    const [firstHolder, secondHolder] = await waitFor(
      async () => {
        const a = await holderOf(first);
        const b = await holderOf(second);
        if (a !== undefined && b !== undefined && a !== b) return [a, b] as const;
      },
      10_000,
      "one Lark socket per gateway",
    );
    expect([firstHolder, secondHolder].sort()).toEqual([gateway.pid, extra.pid].sort());
    expect(first.maxConcurrentSockets()).toBe(1);
    expect(second.maxConcurrentSockets()).toBe(1);

    const dm = (messageId: string, text: string, openId = USER_ID) =>
      larkMessageEvent({ openId, chatId: CHAT_ID, chatType: "p2p", messageId, text });
    const event = dm(REPLAY_MESSAGE_ID, "echo:before takeover");
    const original = first.pushEvent(event);
    await waitFor(
      async () => accepted[0]?.pid === firstHolder || undefined,
      5_000,
      "original callback",
    );
    expect(first.acked(original)).toBe(false);

    const killedAt = performance.now();
    if (firstHolder === gateway.pid) await harness.kill(gateway.index);
    else await extra.kill();
    await waitFor(
      async () => (await holderOf(first)) === secondHolder || undefined,
      TAKEOVER_MS,
      "Lark takeover by the surviving gateway",
      50,
    );
    expect(performance.now() - killedAt).toBeLessThanOrEqual(TAKEOVER_MS);
    expect(first.maxConcurrentSockets()).toBe(1);
    expect(second.maxConcurrentSockets()).toBe(1);
    expect(await holderOf(second)).toBe(secondHolder);

    const redelivery = first.pushEvent(event);
    const blocked = await waitFor(
      async () => accepted.find((entry) => entry.pid === secondHolder),
      5_000,
      "redelivery callback on the surviving gateway",
    );
    // A self-message is ignored and acked on the same socket while the redelivery
    // callback remains pending. This observes socket progress without waiting a fixed time.
    const ignored = first.pushEvent(dm("om_gateway_ignored", "ignored", first.botOpenId));
    expect((await first.waitForAck(ignored)).code).toBe(200);
    expect(first.acked(redelivery)).toBe(false);
    blocked.response.writeHead(204).end();
    expect((await first.waitForAck(redelivery)).code).toBe(200);

    const barrier = first.pushEvent(dm("om_gateway_barrier", "echo:after takeover"));
    expect((await first.waitForAck(barrier)).code).toBe(200);
    await waitFor(
      async () =>
        first.messages.some(
          (message) => first.cardText(first.finalCard(message)) === "after takeover",
        ) || undefined,
      10_000,
      "reply to the next message in the same chat",
    );
    const thread = await db
      .selectFrom("channel_threads")
      .select("conversation_id")
      .where("connection_id", "=", connectionId)
      .where("chat_id", "=", CHAT_ID)
      .where("archived_at", "is", null)
      .executeTakeFirstOrThrow();
    const messages = (await eventsOf(db, thread.conversation_id)).filter(
      (entry) => entry.type === "user_message",
    );
    expect(messages.map((entry) => entry.payload.clientMessageId)).toEqual([
      `${connectionId}:${REPLAY_MESSAGE_ID}`,
      `${connectionId}:om_gateway_barrier`,
    ]);
  } finally {
    await raw.destroy();
  }
});
