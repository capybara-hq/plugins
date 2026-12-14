import { type InboundEvent, isPlatformOnly } from "@capybara-hq/plugin-sdk";
import {
  type FakeSlackServer,
  findSlackButton,
  slackBlockAction,
  slackDmEvent,
  slackMentionEvent,
  startFakeSlack,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { decodeActionValue } from "../src/actions.js";
import { createSlackChannel as provider } from "../src/channel.js";
import plugin from "../src/index.js";
import { createSlackChannel } from "./broker.js";

let slack: FakeSlackServer;
const log = { info() {}, warn() {}, error() {} };
const stops: (() => Promise<void>)[] = [];

beforeAll(async () => {
  slack = await startFakeSlack({ teamId: "T1", botUserId: "UBOT" });
  slack.users.set("U1", {
    id: "U1",
    teamId: "T1",
    name: "alice",
    realName: "Alice Liddell",
    displayName: "Ally",
    image72: "https://avatars.example/u1.png",
  });
});
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  await waitFor(() => slack.openSockets() === 0 || undefined, 5000, "sockets closed");
});
afterAll(async () => {
  await slack?.stop();
});

const channel = () => createSlackChannel({ fetch, apiUrl: slack.apiUrl, log, reconnectBaseMs: 20 });
const config = () => ({ appToken: slack.appToken, botToken: slack.botToken });
const signal = () => new AbortController().signal;
const waitFor = async <T>(fn: () => T | undefined, ms = 5000, what = "condition"): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** 起一条 Socket Mode 长连接；返回收到的事件与停止函数。 */
async function connect(onEvent?: (e: InboundEvent) => Promise<void>) {
  const events: InboundEvent[] = [];
  const ac = new AbortController();
  const before = slack.connectionsOpened();
  const done = channel().connect({
    connectionId: "conn-1",
    config: config(),
    signal: ac.signal,
    onEvent: async (e) => {
      if (onEvent) await onEvent(e);
      events.push(e);
    },
  });
  done.catch(() => {});
  await waitFor(
    () => (slack.connectionsOpened() > before && slack.openSockets() > 0) || undefined,
    5000,
    "socket",
  );
  const stop = async () => {
    ac.abort();
    await done.catch(() => {});
  };
  stops.push(stop);
  return { events, stop, done };
}

describe("plugin manifest", () => {
  it("provides channel@1, declares network and setup check permissions, connection schema validates tokens", () => {
    expect(plugin.name).toBe("slack");
    expect(plugin.provides).toEqual(["channel@1", "identity-source@1", "directory@1"]);
    expect(plugin.permissions).toMatchObject({
      kv: true,
      channelCredentials: expect.arrayContaining([
        expect.objectContaining({ scheme: "slack-socket" }),
      ]),
      network: ["slack.com", "wss-primary.slack.com", "files.slack.com"],
      setupChecks: ["bot-token", "bot-scopes", "app-token"],
    });
    // 部署级：登录的 client id / secret 可选（只用机器人时不填）；directory teamId / botToken optional (overridable)
    const dep = plugin.config?.deployment;
    expect(dep?.parse({})).toMatchObject({ apiUrl: "https://slack.com/api/" });
    expect(dep?.parse({ clientId: "c", clientSecret: "s" })).toMatchObject({ clientId: "c" });
    expect(dep?.parse({ directory: {} })).toMatchObject({ directory: {} });
    expect(dep?.parse({ directory: { teamId: "T1", botToken: "xoxb-1" } })).toMatchObject({
      directory: { teamId: "T1", botToken: "xoxb-1" },
    });
    expect(Object.keys(plugin.config ?? {})).toEqual(["deployment"]);
    const shape = (dep as z.ZodObject<z.ZodRawShape>).shape;
    for (const k of ["apiUrl", "openidUrl", "clientId", "clientSecret"])
      expect(isPlatformOnly(shape[k] as z.ZodTypeAny)).toBe(true);
    expect(isPlatformOnly(shape.directory as z.ZodTypeAny)).toBe(false);
    expect(dep?.safeParse({ directory: { teamId: "T1", botToken: "xapp-1" } }).success).toBe(false);
    // Ruling A26: the tenant is the workspace (T…); an enterprise id (E…) would split identities
    expect(dep?.safeParse({ directory: { teamId: "E1", botToken: "xoxb-1" } }).success).toBe(false);
    const ch = channel();
    expect(ch.features).toEqual({
      cards: true,
      edit: true,
      threads: true,
      progress: true,
      minEditIntervalMs: 2500,
      files: { maxBytes: 1_073_741_824, imageMaxBytes: 1_073_741_824 },
    });
    expect(ch.connectionSchema.safeParse(config()).success).toBe(true);
    expect(
      ch.connectionSchema.safeParse({ appToken: "xoxb-1", botToken: slack.botToken }).success,
    ).toBe(false);
    expect(
      ch.connectionSchema.safeParse({ appToken: slack.appToken, botToken: "xapp-1" }).success,
    ).toBe(false);
  });
});

describe("verify", () => {
  it("auth.test → bot user, name and team (tenant)", async () => {
    expect(await channel().verify({ config: config(), signal: signal() })).toEqual({
      botUserId: "UBOT",
      botName: "capybara",
      tenantId: "T1",
    });
  });

  it("bad bot token → error without the token", async () => {
    const bad = { ...config(), botToken: "xoxb-wrong-secret-value" };
    const err = await channel()
      .verify({ config: bad, signal: signal() })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/invalid_auth/);
    expect((err as Error).message).not.toContain("xoxb-wrong");
  });

  it("rejects an enterprise (E…) or org-wide install token like the directory does", async () => {
    const grid = await startFakeSlack({ teamId: "E1", botUserId: "UBOT" });
    try {
      const ch = createSlackChannel({ fetch, apiUrl: grid.apiUrl, log });
      await expect(
        ch.verify({
          config: { appToken: grid.appToken, botToken: grid.botToken },
          signal: signal(),
        }),
      ).rejects.toThrow(/not a workspace token \(team E1\); use a workspace bot token/);
    } finally {
      await grid.stop();
    }
    slack.failNext("auth.test", {
      body: { ok: true, team_id: "T1", user_id: "UBOT", is_enterprise_install: true },
    });
    await expect(channel().verify({ config: config(), signal: signal() })).rejects.toThrow(
      "Slack bot token comes from an org-wide (enterprise) install; use a workspace bot token",
    );
  });
});

describe("send / update", () => {
  const dmTarget = { chatId: "D1", chatType: "dm" as const };

  it("posts mrkdwn text and returns channel:ts; update edits that message", async () => {
    const ch = channel();
    const { messageId } = await ch.send({
      config: config(),
      target: dmTarget,
      message: { text: "**draft**" },
      signal: signal(),
      locale: "en",
    });
    const m = slack.messages.at(-1);
    expect(m).toMatchObject({ channel: "D1", text: "*draft*" });
    expect(messageId).toBe(`D1:${m?.ts}`);
    await ch.update({
      config: config(),
      target: dmTarget,
      messageId,
      message: { text: "**final**" },
      signal: signal(),
      locale: "en",
    });
    expect(slack.finalText(m as never)).toBe("*final*");
  });

  it("group target with threadId replies in that thread (thread_ts from the root message id)", async () => {
    await channel().send({
      config: config(),
      target: { chatId: "C1", chatType: "group", threadId: "C1:1700.000100" },
      message: { text: "in thread" },
      signal: signal(),
      locale: "en",
    });
    expect(slack.messages.at(-1)).toMatchObject({ channel: "C1", threadTs: "1700.000100" });
  });

  it("oversize text is split into several posts in order; the last message id is returned", async () => {
    const before = slack.messages.length;
    const text = `${"lorem ipsum ".repeat(400)}\n\n`.repeat(3);
    const { messageId } = await channel().send({
      config: config(),
      target: dmTarget,
      message: { text },
      signal: signal(),
      locale: "en",
    });
    const posted = slack.messages.slice(before);
    expect(posted.length).toBeGreaterThan(1);
    for (const p of posted) expect(p.text.length).toBeLessThanOrEqual(4000);
    expect(messageId).toBe(`D1:${posted.at(-1)?.ts}`);
  });

  it("update with oversize text throws too_large without calling Slack", async () => {
    const calls = slack.calls.length;
    const err = await channel()
      .update({
        config: config(),
        target: dmTarget,
        messageId: "D1:1.1",
        message: { text: "y".repeat(4001) },
        signal: signal(),
        locale: "en",
      })
      .catch((e) => e);
    expect(err).toMatchObject({ name: "ChannelSendError", retryable: false, reason: "too_large" });
    expect(slack.calls.length).toBe(calls);
  });

  it("maps Slack failures to ChannelSendError", async () => {
    const ch = channel();
    const send = () =>
      ch
        .send({
          config: config(),
          target: dmTarget,
          message: { text: "x" },
          signal: signal(),
          locale: "en",
        })
        .catch((e) => e);
    slack.failNext("chat.postMessage", { status: 429, retryAfter: 3 });
    expect(await send()).toMatchObject({ retryable: true, retryAfterMs: 3000 });
    slack.failNext("chat.postMessage", { status: 503 });
    expect(await send()).toMatchObject({ retryable: true });
    slack.failNext("chat.postMessage", { error: "token_revoked" });
    expect(await send()).toMatchObject({ retryable: false, reason: "auth" });
    // Text keeps the general table: a missing scope on chat.postMessage is an auth failure
    slack.failNext("chat.postMessage", { error: "missing_scope" });
    expect(await send()).toMatchObject({ retryable: false, reason: "auth" });
    slack.failNext("chat.postMessage", { error: "not_in_channel" });
    expect(await send()).toMatchObject({ retryable: false, reason: "target_gone" });
    slack.failNext("chat.postMessage", { error: "msg_too_long" });
    expect(await send()).toMatchObject({ retryable: false, reason: "too_large" });
    slack.failNext("chat.postMessage", { error: "invalid_blocks" });
    expect(await send()).toMatchObject({ retryable: false, reason: "rejected" });
    slack.failNext("chat.postMessage", { body: { ok: true, channel: "D1" } });
    expect(await send()).toMatchObject({ retryable: false, reason: "rejected" });
  });

  it("cards are posted as Block Kit with locale-specific labels", async () => {
    await channel().send({
      config: config(),
      target: dmTarget,
      message: {
        text: "Link first",
        cards: [{ kind: "bind", url: "https://cap.example/b", text: "Link first" }],
      },
      signal: signal(),
      locale: "zh",
    });
    const m = slack.messages.at(-1);
    expect(findSlackButton(m?.blocks, (b) => b.url === "https://cap.example/b")).toBeDefined();
    expect(JSON.stringify(m?.blocks)).toContain("绑定账号");
  });

  it("a Markdown table is posted as a table block; rejected blocks fall back to a list", async () => {
    const text = "Results\n| k | v |\n|---|---|\n| a | `1` |";
    const ch = channel();
    const before = slack.messages.length;
    await ch.send({
      config: config(),
      target: dmTarget,
      message: { text },
      signal: signal(),
      locale: "en",
    });
    const m = slack.messages.at(-1);
    expect(slack.messages.length).toBe(before + 1);
    expect(m?.blocks?.map((b) => (b as { type: string }).type)).toEqual(["section", "table"]);

    slack.failNext("chat.postMessage", { error: "invalid_blocks" });
    const { messageId } = await ch.send({
      config: config(),
      target: dmTarget,
      message: { text },
      signal: signal(),
      locale: "en",
    });
    const f = slack.messages.at(-1);
    expect(f?.blocks ?? []).toEqual([]);
    // FormData serializes line breaks as CRLF on the wire.
    expect(f?.text).toBe("Results\r\n\r\n• *a* — `1`");
    expect(messageId).toBe(`D1:${f?.ts}`);

    // An edit Slack rejects for its blocks is retried as text too.
    slack.failNext("chat.update", { error: "invalid_attachments" });
    await ch.update({
      config: config(),
      target: dmTarget,
      messageId,
      message: { text: `${text}\n| b | 2 |` },
      signal: signal(),
      locale: "en",
    });
    expect(slack.finalText(f as never)).toBe("Results\r\n\r\n• *a* — `1`\r\n• *b* — 2");
  });
});

describe("sendFile", () => {
  const thread = { chatId: "C1", chatType: "group" as const, threadId: "C1:1700.000100" };
  const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7) % 256);
  const sendFile = (
    opts: {
      name?: string;
      kind?: "image" | "file";
      data?: Uint8Array;
      target?: typeof thread | { chatId: string; chatType: "dm" };
      signal?: AbortSignal;
      log?: typeof log;
    } = {},
  ) =>
    createSlackChannel({ fetch, apiUrl: slack.apiUrl, log: opts.log ?? log }).sendFile?.({
      config: config(),
      target: opts.target ?? thread,
      file: {
        name: opts.name ?? "report.csv",
        contentType: "text/csv",
        kind: opts.kind ?? "file",
        data: opts.data ?? bytes(300),
      },
      signal: opts.signal ?? signal(),
      locale: "en",
      idempotencyKey: "k1",
    });
  const failure = (p: Promise<unknown> | undefined) =>
    (p as Promise<unknown>).then(
      () => {
        throw new Error("expected a failure");
      },
      (e: unknown) => e as Error & { retryable: boolean; reason?: string },
    );

  it("uploads the bytes into the thread as one file (one message), with no message id from the fake", async () => {
    const before = slack.files.length;
    const messages = slack.messages.length;
    const data = bytes(1234);
    const r = await sendFile({ data, kind: "image", name: "chart.png" });
    expect(slack.files.length).toBe(before + 1);
    const f = slack.files.at(-1);
    expect(f).toMatchObject({
      filename: "chart.png",
      title: "chart.png",
      channel: "C1",
      threadTs: "1700.000100",
    });
    expect(Buffer.compare(f?.data as Buffer, Buffer.from(data))).toBe(0);
    expect(slack.messages.length).toBe(messages);
    // The fake's completeUploadExternal answers no shares: no message id
    expect(r).toEqual({});
    const get = slack.calls.filter((c) => c.method === "files.getUploadURLExternal").at(-1);
    expect(get?.body.filename).toBe("chart.png");
    expect(Number(get?.body.length)).toBe(1234);
  });

  it("a DM gets the file without thread_ts", async () => {
    await sendFile({ target: { chatId: "D1", chatType: "dm" } });
    const f = slack.files.at(-1);
    expect(f).toMatchObject({ channel: "D1", filename: "report.csv" });
    expect(f?.threadTs).toBeUndefined();
  });

  it("the message id comes from the shares in completeUploadExternal's answer", async () => {
    slack.failNext("files.completeUploadExternal", {
      body: {
        ok: true,
        files: [{ id: "F1", shares: { public: { C1: [{ ts: "1700.000200" }] } } }],
      },
    });
    expect(await sendFile()).toEqual({ messageId: "C1:1700.000200" });
  });

  it("a model-supplied name is cleaned for Slack (no path separators or control characters)", async () => {
    await sendFile({ name: "../a/b\\c\u0007\u202e.txt" });
    expect(slack.files.at(-1)?.filename).toBe(".._a_b_c.txt");
  });

  it("missing_scope or a wrong token type on any upload step is rejected, never auth", async () => {
    for (const method of ["files.getUploadURLExternal", "files.completeUploadExternal"]) {
      for (const error of ["missing_scope", "not_allowed_token_type"]) {
        slack.failNext(method, { error });
        expect(await failure(sendFile())).toMatchObject({
          name: "ChannelSendError",
          retryable: false,
          reason: "rejected",
        });
      }
    }
    // Other errors keep the general table
    slack.failNext("files.completeUploadExternal", { error: "not_in_channel" });
    expect(await failure(sendFile())).toMatchObject({ retryable: false, reason: "target_gone" });
    slack.failNext("files.getUploadURLExternal", { error: "token_revoked" });
    expect(await failure(sendFile())).toMatchObject({ retryable: false, reason: "auth" });
    slack.failNext("files.getUploadURLExternal", { status: 429, retryAfter: 2 });
    expect(await failure(sendFile())).toMatchObject({ retryable: true, retryAfterMs: 2000 });
    slack.failNext("files.getUploadURLExternal", { body: { ok: true } });
    expect(await failure(sendFile())).toMatchObject({ retryable: false, reason: "rejected" });
  });

  it("a failed upload POST is mapped by status, and no error or log names the upload URL", async () => {
    const lines: string[] = [];
    const capture = {
      info: (...m: unknown[]) => lines.push(JSON.stringify(m)),
      warn: (...m: unknown[]) => lines.push(JSON.stringify(m)),
      error: (...m: unknown[]) => lines.push(JSON.stringify(m)),
    };
    const cases: [number, Record<string, unknown>][] = [
      [500, { retryable: true }],
      [503, { retryable: true }],
      [429, { retryable: true }],
      [413, { retryable: false, reason: "too_large" }],
      [400, { retryable: false, reason: "rejected" }],
    ];
    for (const [status, expected] of cases) {
      const before = slack.files.length;
      slack.failNext("upload", { status });
      const e = await failure(sendFile({ log: capture }));
      expect(e).toMatchObject({ name: "ChannelSendError", ...expected });
      expect(e.message).toBe(`files upload failed with status ${status}`);
      const url = slack.calls.filter((c) => c.method === "files.getUploadURLExternal").length;
      expect(url).toBeGreaterThan(0);
      for (const text of [e.message, String(e.stack), JSON.stringify(e), String(e.cause ?? "")]) {
        expect(text).not.toContain(slack.url);
        expect(text).not.toContain("/upload/");
        expect(text).not.toMatch(/F\d{8}/);
      }
      expect(slack.files.length).toBe(before);
    }
    slack.failNext("upload", { status: 429, retryAfter: 3 });
    expect(await failure(sendFile({ log: capture }))).toMatchObject({
      retryable: true,
      retryAfterMs: 3000,
    });
    for (const l of lines) {
      expect(l).not.toContain(slack.url);
      expect(l).not.toContain("/upload/");
    }
  });

  it("does not retry: one upload POST per call", async () => {
    // The fake records Web API calls only, so the upload POSTs are counted at fetch
    const posts: string[] = [];
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/upload/")) posts.push(url);
      return real(input, init);
    });
    try {
      slack.failNext("upload", { status: 500 }, 2);
      await failure(sendFile());
      expect(posts.length).toBe(1);
      // The second queued failure is still there: the plugin made no second upload
      await failure(sendFile());
      expect(posts.length).toBe(2);
      expect(await sendFile()).toEqual({});
      expect(posts.length).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("an abort during the upload rejects without completing the upload", async () => {
    const before = slack.files.length;
    slack.delay("upload", 2000);
    try {
      const ac = new AbortController();
      const p = failure(sendFile({ signal: ac.signal }));
      setTimeout(() => ac.abort(), 50);
      const e = await p;
      expect(e).toMatchObject({ retryable: true, message: "files upload aborted" });
      expect(slack.files.length).toBe(before);
    } finally {
      slack.delay("upload", 0);
    }
  });
});

describe("connect (Socket Mode)", () => {
  it("DM → onEvent with profile, then ack; ack happens only after onEvent resolves", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { events } = await connect(() => gate);
    const env = slack.pushEvent(slackDmEvent("U1", "hi <@UBOT>", { ts: "1.1", team: "T1" }));
    await new Promise((r) => setTimeout(r, 300));
    expect(slack.acked(env)).toBe(false);
    release();
    await slack.waitForAck(env);
    expect(events).toEqual([
      {
        type: "message",
        messageId: "DU1:1.1",
        target: { chatId: "DU1", chatType: "dm" },
        sender: {
          externalId: "U1",
          tenantId: "T1",
          displayName: "Ally",
          avatarUrl: "https://avatars.example/u1.png",
        },
        text: "hi",
        mentionsBot: false,
      },
    ]);
  });

  it("onEvent rejects → no ack (Slack redelivers)", async () => {
    await connect(async () => {
      throw new Error("enqueue failed");
    });
    const env = slack.pushEvent(slackDmEvent("U1", "hello", { ts: "1.2" }));
    await new Promise((r) => setTimeout(r, 500));
    expect(slack.acked(env)).toBe(false);
  });

  it("ignored events (bot messages, edits) are acked without onEvent", async () => {
    const { events } = await connect();
    const e1 = slack.pushEvent(slackDmEvent("U1", "x", { extra: { bot_id: "B1" } }));
    const e2 = slack.pushEvent(slackDmEvent("U1", "x", { extra: { subtype: "message_changed" } }));
    await slack.waitForAck(e1);
    await slack.waitForAck(e2);
    expect(events).toEqual([]);
  });

  it("app_mention → group message; team_join → directory_changed", async () => {
    const { events } = await connect();
    const e1 = slack.pushEvent(
      slackMentionEvent("U1", "UBOT", "help", { ts: "2.1", channel: "C9" }),
    );
    await slack.waitForAck(e1);
    const e2 = slack.pushEvent({ type: "team_join", user: { id: "U5" } });
    await slack.waitForAck(e2);
    expect(events[0]).toMatchObject({
      type: "message",
      messageId: "C9:2.1",
      target: { chatId: "C9", chatType: "group" },
      text: "help",
      mentionsBot: true,
    });
    expect(events[1]).toEqual({ type: "directory_changed", tenantId: "T1" });
  });

  it("@bot /name args → the text starts with the slash command (phase D skill invocation)", async () => {
    const { events } = await connect();
    const e = slack.pushEvent(
      slackMentionEvent("U1", "UBOT", "/fix-issue 7", { ts: "2.2", channel: "C9" }),
    );
    await slack.waitForAck(e);
    expect(events[0]).toMatchObject({ type: "message", text: "/fix-issue 7", mentionsBot: true });
  });

  it("button click → card_action (eventId, card message id), then ack", async () => {
    const ch = channel();
    await ch.send({
      config: config(),
      target: { chatId: "C1", chatType: "group", threadId: "C1:1700.000100" },
      message: {
        text: "Approve?",
        cards: [
          {
            kind: "approval",
            id: "ap-1",
            title: "Approve?",
            toolName: "t",
            agentName: "A",
            inputPreview: "{}",
            scopes: ["once"],
            expiresAt: "2026-10-20T10:00:00Z",
            state: "pending",
            webUrl: "https://cap.example/c",
          },
        ],
      },
      signal: signal(),
      locale: "en",
    });
    const msg = slack.messages.at(-1);
    if (!msg) throw new Error("no message");
    const btn = findSlackButton(msg.blocks, (b) => b.action_id === "cap_a_once");
    expect(decodeActionValue(btn?.value ?? "")).toEqual({
      k: "a",
      id: "ap-1",
      action: "approve",
      scope: "once",
    });
    const { events } = await connect();
    const env = slack.pushInteractive(
      slackBlockAction({ id: "U1", teamId: "T1" }, msg, btn as never, { actionTs: "1800.5" }),
    );
    await slack.waitForAck(env);
    expect(events).toEqual([
      {
        type: "card_action",
        messageId: `C1:${msg.ts}`,
        eventId: `C1:${msg.ts}:U1:1800.5`,
        target: { chatId: "C1", chatType: "group", threadId: "C1:1700.000100" },
        sender: {
          externalId: "U1",
          tenantId: "T1",
          displayName: "Ally",
          avatarUrl: "https://avatars.example/u1.png",
        },
        action: { cardKind: "approval", cardId: "ap-1", action: "approve", scope: "once" },
      },
    ]);
    // 链接按钮的点击也要确认，但不交给内核
    const link = findSlackButton(msg.blocks, (b) => b.url !== undefined);
    const env2 = slack.pushInteractive(
      slackBlockAction({ id: "U1", teamId: "T1" }, msg, link as never),
    );
    await slack.waitForAck(env2);
    expect(events).toHaveLength(1);
  });

  it("a question choice button → card_action with the boolean answer, then ack", async () => {
    const ch = channel();
    await ch.send({
      config: config(),
      target: { chatId: "D1", chatType: "dm" },
      message: {
        text: "Confirm",
        cards: [
          {
            kind: "question",
            id: "q-1",
            state: "pending",
            webUrl: "https://cap.example/c",
            form: {
              title: "Browser handoff",
              body: "Finish the login, then confirm",
              fields: [
                {
                  key: "done",
                  label: "Done",
                  required: true,
                  schema: { type: "boolean" },
                  choices: [
                    { value: true, label: "Done" },
                    { value: false, label: "Cancel" },
                  ],
                },
              ],
            },
          },
        ],
      },
      signal: signal(),
      locale: "en",
    });
    const msg = slack.messages.at(-1);
    if (!msg) throw new Error("no message");
    expect(JSON.stringify(msg.blocks)).toContain("Finish the login, then confirm");
    const btn = findSlackButton(msg.blocks, (b) => b.action_id === "cap_q_1");
    const { events } = await connect();
    const env = slack.pushInteractive(
      slackBlockAction({ id: "U1", teamId: "T1" }, msg, btn as never, { actionTs: "1800.6" }),
    );
    await slack.waitForAck(env);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "card_action",
      action: { cardKind: "question", cardId: "q-1", action: "answer", answer: { done: false } },
    });
  });

  it("profile lookup failure does not block the event", async () => {
    const { events } = await connect();
    const env = slack.pushEvent(slackDmEvent("U404", "hey", { ts: "8.1" }));
    await slack.waitForAck(env);
    expect(events[0]).toMatchObject({ sender: { externalId: "U404" } });
    expect((events[0] as { sender: { displayName?: string } }).sender.displayName).toBeUndefined();
  });

  it("reconnects after Slack asks to refresh the connection", async () => {
    const { events } = await connect();
    const opened = slack.connectionsOpened();
    slack.disconnectAll();
    await waitFor(
      () => slack.connectionsOpened() > opened && slack.openSockets() === 1,
      10_000,
      "reconnect",
    );
    const env = slack.pushEvent(slackDmEvent("U1", "again", { ts: "9.1" }));
    await slack.waitForAck(env);
    expect(events.at(-1)).toMatchObject({ text: "again" });
  });

  it("returns promptly when aborted and closes the socket", async () => {
    const { stop, done } = await connect();
    const t = Date.now();
    await stop();
    await done;
    expect(Date.now() - t).toBeLessThan(4000);
    await waitFor(() => slack.openSockets() === 0 || undefined, 3000, "socket closed");
  });

  it("abort while apps.connections.open is in flight leaves no socket open", async () => {
    slack.delay("apps.connections.open", 400);
    try {
      const calls = slack.calls.filter((c) => c.method === "apps.connections.open").length;
      const opened = slack.connectionsOpened();
      const ac = new AbortController();
      const done = channel().connect({
        connectionId: "c-abort",
        config: config(),
        signal: ac.signal,
        onEvent: async () => {},
      });
      await waitFor(
        () =>
          slack.calls.filter((c) => c.method === "apps.connections.open").length > calls ||
          undefined,
        5000,
        "apps.connections.open in flight",
      );
      ac.abort();
      await done;
      await waitFor(() => slack.connectionsOpened() > opened || undefined, 5000, "open answered");
      await new Promise((r) => setTimeout(r, 800));
      expect(slack.openSockets()).toBe(0);
    } finally {
      slack.delay("apps.connections.open", 0);
    }
  });

  it("link_disabled → connect rejects with the reason (kernel records last_error)", async () => {
    const { done } = await connect();
    slack.disconnectAll("link_disabled");
    const err = await done.then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/link_disabled/);
  });

  it("connections that keep closing right away → backoff, then reject after 5 in a row", async () => {
    slack.dropNextConnections(100);
    try {
      const opened = slack.connectionsOpened();
      const t = Date.now();
      const err = await channel()
        .connect({
          connectionId: "c-flap",
          config: config(),
          signal: AbortSignal.timeout(20_000),
          onEvent: async () => {},
        })
        .then(
          () => undefined,
          (e: Error) => e,
        );
      expect(err?.message).toMatch(/keeps closing/);
      expect(slack.connectionsOpened() - opened).toBe(5);
      // 退避：20 + 40 + 80 + 160 毫秒（各乘 0.5–1 的抖动）≥ 150 毫秒
      expect(Date.now() - t).toBeGreaterThanOrEqual(150);
    } finally {
      slack.dropNextConnections(0);
    }
  }, 20_000);

  it("invalid app token → connect rejects without leaking the token", async () => {
    const err = await channel()
      .connect({
        connectionId: "c",
        config: { appToken: "xapp-wrong-app-token", botToken: slack.botToken },
        signal: signal(),
        onEvent: async () => {},
      })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/invalid_auth/);
    expect((err as Error).message).not.toContain("xapp-wrong");
  });
});

it("refuses raw connection credentials when the host broker is absent", async () => {
  const before = slack.calls.length;
  await expect(provider({ log }).verify({ config: config(), signal: signal() })).rejects.toThrow(
    "brokered bot token",
  );
  expect(slack.calls).toHaveLength(before);
});
