import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import {
  createDb,
  createLocalAccount,
  eventsOf,
  type FakeTelegramMessage,
  type FakeTelegramServer,
  type Harness,
  kernelDb,
  TEST_PASSWORD as PW,
  pidOwningLocalPort,
  startFakeTelegram,
  type TgUser,
  telegramPrivateMessage,
  waitFor,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTelegramReplicaHarness } from "./fixtures/harness.js";

/** The plugin's directory: extensions named by package resolve from here. */
const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const TELEGRAM = fileURLToPath(new URL("./fixtures/telegram.mjs", import.meta.url));
const LEASE_TTL_MS = 3000;
/** How long Redis writes are held: the killed holder's onEvent and offset write never finish. */
const HOLD_MS = 4000;
const ALICE: TgUser = { id: 7401, first_name: "Alice" };

/** One command on a short-lived RESP connection, expecting a simple string or integer. */
function redisCommand(url: string, args: string[]): Promise<string> {
  const u = new URL(url);
  const frame = `*${args.length}\r\n${args.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join("")}`;
  return new Promise((resolve, reject) => {
    const socket = connect(Number(u.port || 6379), u.hostname);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (line: string) => {
      socket.end();
      if (line.startsWith("-")) reject(new Error(`redis ${args[0]}: ${line.trim()}`));
      else resolve(line);
    });
    socket.on("error", reject);
  });
}

// Both windows leave the update unconfirmed. Only the second already has a durable inbound job.
describe.each(["during onEvent", "after enqueue before offset"])(
  "Telegram takeover %s",
  (window) => {
    let tg: FakeTelegramServer;
    let h: Harness;
    let raw: ReturnType<typeof createDb>;

    beforeAll(async () => {
      tg = await startFakeTelegram();
      h = await createTelegramReplicaHarness({
        kvWriteFixture: "telegram",
        channelFixture: {
          plugin: "telegram",
          entry: TELEGRAM,
          version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
            .version,
          origin: new URL(tg.apiUrl).origin,
        },
        resolveFrom: PLUGIN_DIR,
        extensions: ["@capybara-hq/plugin-model-fake", TELEGRAM],
        extensionConfig: { telegram: { apiUrl: tg.apiUrl } },
        config: {
          auth: { cookieSecure: false },
          http: { publicUrl: "https://cap.example" },
          channels: { leaseTtlMs: LEASE_TTL_MS, scanIntervalMs: 300 },
          runtime: { jobLockMs: 2000, stalledIntervalMs: 1000 },
        },
      });
      raw = createDb(h.dbUrl, 3);
    }, 120_000);

    afterAll(async () => {
      await raw?.destroy();
      await h?.stop();
      await tg?.close();
    });

    type Json = Record<string, unknown>;

    it("one reply per update when the holder dies", async () => {
      const db = kernelDb(raw);
      let cookie = "";
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await h.request(path, {
          method,
          headers: {
            "x-capybara-csrf": "1",
            ...(cookie !== "" && { cookie }),
            ...(body !== undefined && { "content-type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        if (path === "/api/v1/auth/login") {
          cookie = res.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        }
        return { status: res.status, json: (text === "" ? {} : JSON.parse(text)) as Json };
      };

      const ownerId = await createLocalAccount(db, "owner", "O");
      expect(
        (await call("POST", "/api/v1/auth/login", { login: "owner", password: PW })).status,
      ).toBe(200);
      const org = await call("POST", "/api/v1/orgs", { name: "Acme" });
      expect(org.status).toBe(201);
      const base = `/api/v1/orgs/${(org.json.org as { id: string }).id}`;
      for (const plugin of ["model-fake", "telegram"]) {
        const on = await call("PUT", `${base}/extensions/${plugin}`, { enabled: true });
        expect(on.status, JSON.stringify(on.json)).toBe(200);
      }
      const ag = await call("POST", `${base}/agents`, {
        definition: {
          name: "Helper",
          instructions: "Be helpful.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: [],
        },
        visibility: "org",
      });
      expect(ag.status, JSON.stringify(ag.json)).toBe(201);
      await db
        .insertInto("identities")
        .values({ source: "telegram:global", external_id: String(ALICE.id), account_id: ownerId })
        .execute();
      const ch = await call("POST", `${base}/channels`, {
        plugin: "telegram",
        name: "Acme Telegram",
        agentId: (ag.json.agent as { id: string }).id,
        config: { botToken: tg.bot.token },
        processDisplay: "off",
      });
      expect(ch.status, JSON.stringify(ch.json)).toBe(201);
      const connId = (ch.json.channel as { id: string }).id;

      const finalText = (m: FakeTelegramMessage) =>
        tg.edits.findLast((e) => e.chatId === m.chatId && e.messageId === m.messageId)?.text ??
        m.text;
      const repliesWith = (text: string) =>
        tg.messages.filter((m) => m.chatId === ALICE.id && finalText(m) === text);
      const getUpdates = () => tg.calls.filter((c) => c.method.toLowerCase() === "getupdates");

      await waitFor(async () => tg.activePollers() === 1 || undefined, 15_000, "one poller");
      tg.push(telegramPrivateMessage(ALICE, "echo:before takeover"));
      await waitFor(async () => repliesWith("before takeover")[0], 20_000, "first reply");

      const pids = h.replicas.map((r) => r.pid);
      const holderPid = await waitFor(
        async () => {
          const ports = tg.pollerPeerPorts();
          if (ports.length !== 1) return undefined;
          return pidOwningLocalPort(ports[0] as number, pids);
        },
        15_000,
        "the replica holding the poll",
        100,
      );
      const holder = h.replicas.find((r) => r.pid === holderPid);
      const survivor = h.replicas.find((r) => r.pid !== holderPid);
      if (!holder || !survivor) throw new Error("holder not found");

      // poll.ts awaits onEvent before writing this offset. Hold only that write so the
      // enqueue, dedupe marker, lease renewal and other replica all remain live.
      const gate =
        window === "after enqueue before offset"
          ? await h.holdKvWrites(holder.index, `offset/${tg.bot.id}`)
          : undefined;
      if (!gate) await redisCommand(h.redisUrl, ["CLIENT", "PAUSE", String(HOLD_MS), "WRITE"]);
      const updateId = tg.push(telegramPrivateMessage(ALICE, "echo:across the takeover"));
      if (gate) await gate.wait();
      else
        await waitFor(
          async () => tg.activePollers() === 0 || undefined,
          10_000,
          "holder fetched it",
          20,
        );
      const killedAt = Date.now();
      await h.kill(holder.index);

      // The survivor takes the lease over and fetches the unconfirmed update again
      await waitFor(
        async () =>
          getUpdates().some((c) => c.at >= killedAt && Number(c.params.offset ?? 0) <= updateId) ||
          undefined,
        LEASE_TTL_MS + HOLD_MS + 15_000,
        "the survivor fetches the same update again",
        100,
      );
      await waitFor(async () => repliesWith("across the takeover")[0], 30_000, "reply");
      // Barrier: a later update in the same chat is answered after it
      tg.push(telegramPrivateMessage(ALICE, "echo:barrier"));
      await waitFor(async () => repliesWith("barrier")[0], 30_000, "barrier reply");

      const thread = await db
        .selectFrom("channel_threads")
        .select("conversation_id")
        .where("connection_id", "=", connId)
        .where("chat_id", "=", String(ALICE.id))
        .executeTakeFirstOrThrow();
      await waitFor(
        async () =>
          (await eventsOf(db, thread.conversation_id)).filter((e) => e.type === "run_finished")
            .length >= 3 || undefined,
        20_000,
        "three runs finished",
      );
      const events = await eventsOf(db, thread.conversation_id);
      const count = (type: string) => events.filter((e) => e.type === type).length;
      expect(repliesWith("across the takeover")).toHaveLength(1);
      // Event-log idempotency can mask a second enqueue. Count the retained BullMQ
      // jobs too, regardless of their ids, in this harness's dedicated Valkey.
      const jobs = await redisCommand(h.redisUrl, [
        "EVAL",
        `local n = 0
         for _, k in ipairs(redis.call("KEYS", "*:cap-kernel-channels:*")) do
           if redis.call("TYPE", k).ok == "hash" and redis.call("HGET", k, "name") == "inbound" then
             local d = cjson.decode(redis.call("HGET", k, "data"))
             if d.connectionId == ARGV[1] and d.event.text == ARGV[2] then n = n + 1 end
           end
         end
         return n`,
        "0",
        connId,
        "echo:across the takeover",
      ]);
      expect(jobs.trim()).toBe(":1");
      expect(count("user_message")).toBe(3);
      expect(count("run_started")).toBe(3);
      expect(repliesWith("before takeover")).toHaveLength(1);
      expect(tg.maxConcurrentPollers()).toBe(1);
    }, 180_000);
  },
);
