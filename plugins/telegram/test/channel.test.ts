import type { ChannelBroker } from "@capybara-hq/plugin-sdk";
import { ChannelSendError } from "@capybara-hq/plugin-sdk";
import { type FakeTelegramServer, startFakeTelegram } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTelegramChannel as directChannel } from "../src/channel.js";
import { TEXT_LIMIT, visibleLength } from "../src/html.js";
import type { Kv } from "../src/threads.js";
import { createTelegramChannel } from "./broker.js";

let tg: FakeTelegramServer;
beforeAll(async () => {
  tg = await startFakeTelegram({
    bots: [
      { token: "111:plain", id: 111, username: "plain_bot" },
      {
        token: "222:loud",
        id: 222,
        username: "loud_bot",
        canReadAllGroupMessages: true,
        hasTopicsEnabled: true,
      },
    ],
  });
});
afterAll(async () => {
  await tg?.close();
});
beforeEach(() => {
  tg.messages.length = 0;
  tg.edits.length = 0;
  tg.calls.length = 0;
});

const memoryKv = () => {
  const data = new Map<string, string>();
  const kv = {
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: string) => {
      data.set(key, value);
    },
  } as unknown as Kv;
  return { kv, data };
};
const warnings: string[] = [];
const log = {
  info() {},
  warn: (m: string) => void warnings.push(m),
  error() {},
};
const config = { botToken: "111:plain" };
const signal = () => new AbortController().signal;
const make = (kv?: Kv) =>
  createTelegramChannel({ fetch, apiUrl: tg.apiUrl, log, ...(kv && { kv }) });
const dm = { chatId: "42", chatType: "dm" as const };
const approval = {
  kind: "approval" as const,
  id: "ap1",
  title: "Run deploy",
  toolName: "deploy",
  agentName: "Bot",
  inputPreview: "{}",
  scopes: ["once" as const],
  expiresAt: "2026-11-09T00:00:00Z",
  state: "pending" as const,
  webUrl: "https://cap.example/c/1",
};
const question = (state: "pending" | "answered") => ({
  kind: "question" as const,
  id: "q1",
  state,
  webUrl: "https://cap.example/c/2",
  form: {
    title: "Pick one",
    fields: [
      { key: "env", label: "Env", schema: { type: "string" as const, enum: ["dev", "prod"] } },
    ],
  },
});
type Button = { text: string; url?: string; callback_data?: string };
const buttonsOf = (m: { replyMarkup?: unknown } | undefined): Button[] =>
  ((m?.replyMarkup as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard ?? []).flat();
const base = { config, locale: "en" as const, signal: signal() };
const sendErr = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x) => x,
  );
  expect(e).toBeInstanceOf(ChannelSendError);
  return e as ChannelSendError;
};

describe("verify", () => {
  it("returns the bot identity with a tenant that is never the sender tenant", async () => {
    const r = await make().verify({ config, signal: signal() });
    expect(r).toEqual({ botUserId: "111", botName: "@plain_bot", tenantId: "bot111" });
    expect(r.tenantId).not.toBe("global");
  });

  it("warns about privacy mode on (no plain @mentions in groups) and private-chat topics, never with the token", async () => {
    // privacy mode off, topics on: only the topics warning
    warnings.length = 0;
    await make().verify({ config: { botToken: "222:loud" }, signal: signal() });
    expect(warnings).toHaveLength(1);
    expect(warnings.join(" ")).toContain("topic");
    expect(warnings.join(" ")).not.toContain("loud");
    // privacy mode on (the default): the group mention warning
    warnings.length = 0;
    await make().verify({ config, signal: signal() });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("privacy mode is on");
  });
});

describe("send", () => {
  it("sends a dm as HTML without link previews and returns <chat>:<id>", async () => {
    const r = await make().send({ ...base, target: dm, message: { text: "**hi** a<b" } });
    expect(tg.messages).toHaveLength(1);
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
    const call = tg.calls.find((c) => c.method === "sendMessage");
    expect(call?.params).toMatchObject({
      chat_id: "42",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
    expect(String(call?.params.text)).toBe("<b>hi</b> a&lt;b");
  });

  it("splits long text and returns the last id; ignores idempotencyKey", async () => {
    const text = `${"a".repeat(TEXT_LIMIT - 10)} ${"b".repeat(100)}`;
    const r = await make().send({ ...base, target: dm, message: { text }, idempotencyKey: "k1" });
    expect(tg.messages).toHaveLength(2);
    expect(r.messageId).toBe(`42:${tg.messages[1]?.messageId}`);
    expect(JSON.stringify(tg.calls.map((c) => c.params))).not.toContain("k1");
  });

  it("sends the text and a card as one message, the text first, with the keyboard", async () => {
    const r = await make().send({
      ...base,
      target: dm,
      message: { text: "see", cards: [approval] },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text.startsWith("see\n\n")).toBe(true);
    expect(tg.messages[0]?.text).toContain("deploy");
    expect(tg.messages[0]?.replyMarkup).toBeDefined();
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
  });

  it("sends a question card with the kernel's fixed text as one message", async () => {
    const r = await make(memoryKv().kv).send({
      ...base,
      target: dm,
      message: { text: "Your input is needed", cards: [question("pending")] },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text).toContain("Your input is needed");
    expect(tg.messages[0]?.text).toContain("Pick one");
    const labels = buttonsOf(tg.messages[0]).map((b) => b.text);
    expect(labels).toEqual(["dev", "prod", "Open on web"]);
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
  });

  it("sends an approval card whose text is its title once", async () => {
    await make().send({
      ...base,
      target: dm,
      message: { text: approval.title, cards: [approval] },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text.split(approval.title)).toHaveLength(2);
  });

  it("sends a connect card with its text as one message", async () => {
    await make().send({
      ...base,
      target: dm,
      message: {
        text: "Connect Jira to continue",
        cards: [{ kind: "connect", appName: "Jira", url: "https://x.example/auth" }],
      },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text).toContain("Connect Jira to continue");
    expect(buttonsOf(tg.messages[0])).toEqual([{ text: "Connect", url: "https://x.example/auth" }]);
  });

  it("cuts an over-long card message to the limit instead of splitting it", async () => {
    const text = `**${"a ".repeat(TEXT_LIMIT)}a**`;
    await make().send({ ...base, target: dm, message: { text, cards: [approval] } });
    expect(tg.messages).toHaveLength(1);
    const html = tg.messages[0]?.text ?? "";
    expect(visibleLength(html)).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(html.startsWith("<b>a a")).toBe(true);
    expect(html).toContain("…</b>\n\n");
    expect(html).toContain("deploy");
    expect(tg.messages[0]?.replyMarkup).toBeDefined();
  });

  it("cuts the card itself when the card alone is over the limit", async () => {
    const huge = { ...approval, inputPreview: "x".repeat(TEXT_LIMIT * 2) };
    await make().send({ ...base, target: dm, message: { text: "lead", cards: [huge] } });
    expect(tg.messages).toHaveLength(1);
    const html = tg.messages[0]?.text ?? "";
    expect(visibleLength(html)).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(html).not.toContain("lead");
    expect(html).toMatch(/…(<\/[a-z]+>)*$/);
    expect(html.split("<code>").length).toBe(html.split("</code>").length);
  });

  it("resends a card without URL buttons, the link in the text, when Telegram rejects one", async () => {
    tg.failNext("sendMessage", {
      status: 400,
      description:
        "Bad Request: inline keyboard button URL 'http://localhost:3000/c/1' is invalid: Wrong HTTP URL",
    });
    const card = { ...approval, webUrl: "http://localhost:3000/c/1" };
    const r = await make(memoryKv().kv).send({
      ...base,
      target: dm,
      message: { text: "", cards: [card] },
    });
    const sends = tg.calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(2);
    const first = JSON.stringify(sends[0]?.params.reply_markup);
    expect(first).toContain('"url"');
    const markup = sends[1]?.params.reply_markup as { inline_keyboard: Record<string, string>[][] };
    const flat = markup.inline_keyboard.flat();
    expect(flat.map((b) => b.text)).toEqual(["Approve once", "Deny"]);
    expect(flat.every((b) => "callback_data" in b && !("url" in b))).toBe(true);
    expect(String(sends[1]?.params.text)).toContain(
      '<a href="http://localhost:3000/c/1">http://localhost:3000/c/1</a>',
    );
    expect(tg.messages).toHaveLength(1);
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
  });

  it("does not retry other 400s without URL buttons", async () => {
    tg.failNext("sendMessage", {
      status: 400,
      description: "Bad Request: can't parse entities",
    });
    const e = await sendErr(
      make().send({ ...base, target: dm, message: { text: "", cards: [approval] } }),
    );
    expect(e.retryable).toBe(false);
    expect(tg.calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
  });

  it("sends only the card when the text repeats the card's headline (the bind prompt)", async () => {
    const text = "Please link your Capybara account before chatting with me.";
    await make().send({
      ...base,
      target: dm,
      message: { text, cards: [{ kind: "bind", url: "https://cap.example/bind/t", text }] },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text).toBe(text);
    expect(tg.messages[0]?.replyMarkup).toBeDefined();
  });

  it("still sends the text when it only starts with the card's headline", async () => {
    const headline = "Please link your Capybara account before chatting with me.";
    const text = `${headline} It takes a minute.`;
    await make().send({
      ...base,
      target: dm,
      message: {
        text,
        cards: [{ kind: "bind", url: "https://cap.example/bind/t", text: headline }],
      },
    });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.text).toBe(`${text}\n\n${headline}`);
    expect(tg.messages[0]?.replyMarkup).toBeDefined();
  });

  it("sends only the card when the text is empty", async () => {
    await make().send({ ...base, target: dm, message: { text: "", cards: [approval] } });
    expect(tg.messages).toHaveLength(1);
  });

  it("rejects an empty message without calling Telegram", async () => {
    const e = await sendErr(make().send({ ...base, target: dm, message: { text: " " } }));
    expect(e.retryable).toBe(false);
    expect(tg.calls).toHaveLength(0);
  });

  it("replies to the thread root in a group and records every sent message", async () => {
    const { kv, data } = memoryKv();
    const group = { chatId: "-100", chatType: "group" as const, threadId: "-100:5" };
    const r = await make(kv).send({
      ...base,
      target: group,
      message: { text: "ok", cards: [approval] },
    });
    expect(tg.calls.filter((c) => c.method === "sendMessage")[0]?.params).toMatchObject({
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
    });
    expect(tg.messages).toHaveLength(1);
    for (const m of tg.messages) expect(data.get(`thread/111/-100:${m.messageId}`)).toBe("-100:5");
    expect(r.messageId).toBe(`-100:${tg.messages[0]?.messageId}`);
  });

  it("records nothing for a group send without a threadId", async () => {
    const { kv, data } = memoryKv();
    await make(kv).send({
      ...base,
      target: { chatId: "-100", chatType: "group" },
      message: { text: "ok" },
    });
    expect(data.size).toBe(0);
  });

  it("uses the recorded forum topic as message_thread_id", async () => {
    const { kv } = memoryKv();
    await kv.set("topic/111/-100:5", "77", { ttlSeconds: 1 });
    await make(kv).send({
      ...base,
      target: { chatId: "-100", chatType: "group", threadId: "-100:5" },
      message: { text: "ok" },
    });
    expect(tg.calls.find((c) => c.method === "sendMessage")?.params.message_thread_id).toBe(77);
  });

  it("maps a blocked bot to target_gone and a flood wait to a retryable error", async () => {
    tg.failNext("sendMessage", {
      status: 403,
      description: "Forbidden: bot was blocked by the user",
    });
    const gone = await sendErr(make().send({ ...base, target: dm, message: { text: "x" } }));
    expect(gone).toMatchObject({ retryable: false, reason: "target_gone" });
    tg.failNext("sendMessage", {
      status: 429,
      description: "Too Many Requests: retry after 3",
      retryAfter: 3,
    });
    const limited = await sendErr(make().send({ ...base, target: dm, message: { text: "x" } }));
    expect(limited).toMatchObject({ retryable: true, retryAfterMs: 3000 });
  });

  it("still resolves when recording the thread fails, and warns", async () => {
    const kv = {
      get: async () => null,
      set: async () => {
        throw new Error("kv down");
      },
    } as unknown as Kv;
    warnings.length = 0;
    const r = await make(kv).send({
      ...base,
      target: { chatId: "-100", chatType: "group", threadId: "-100:5" },
      message: { text: "ok" },
    });
    expect(r.messageId).toMatch(/^-100:\d+$/);
    expect(tg.messages).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  it("part 2 failing with 429 is retryable and part 1 stays recorded", async () => {
    const { kv, data } = memoryKv();
    const inner = kv.set.bind(kv);
    // The first record happens after part 1 and before part 2: arm the failure there.
    kv.set = (async (k: string, v: string, o: { ttlSeconds: number }) => {
      await inner(k, v, o as never);
      tg.failNext("sendMessage", { status: 429, description: "Too Many Requests", retryAfter: 2 });
    }) as Kv["set"];
    const text = `${"a".repeat(TEXT_LIMIT - 10)} ${"b".repeat(100)}`;
    const e = await sendErr(
      make(kv).send({
        ...base,
        target: { chatId: "-100", chatType: "group", threadId: "-100:5" },
        message: { text },
      }),
    );
    expect(e).toMatchObject({ retryable: true, retryAfterMs: 2000 });
    expect(tg.messages).toHaveLength(1);
    expect(data.get(`thread/111/-100:${tg.messages[0]?.messageId}`)).toBe("-100:5");
  });

  it("rejects a malformed thread id without calling Telegram", async () => {
    const e = await sendErr(
      make().send({
        ...base,
        target: { chatId: "-100", chatType: "group", threadId: "nope" },
        message: { text: "x" },
      }),
    );
    expect(e.retryable).toBe(false);
  });
});

/** The channel's `sendFile` (optional in the contract; this channel has it). */
const fileSender = (c: ReturnType<typeof createTelegramChannel>) => {
  const f = c.sendFile;
  if (!f) throw new Error("sendFile missing");
  return f.bind(c);
};

describe("sendFile", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const image = { name: "chart.png", contentType: "image/png", kind: "image" as const, data: png };
  const pdf = {
    name: "report.pdf",
    contentType: "application/pdf",
    kind: "file" as const,
    data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  };

  it("declares a native progress card (cards and edits)", () => {
    expect(make().features).toMatchObject({ cards: true, edit: true, progress: true });
  });

  it("declares files: 50 MB documents, 10 MB photos", () => {
    expect(make().features.files).toEqual({ maxBytes: 50_000_000, imageMaxBytes: 10_000_000 });
  });

  it("sends an image as a photo into the recorded topic, replying to the root, and records it", async () => {
    const { kv, data } = memoryKv();
    await kv.set("topic/111/-100:5", "77", { ttlSeconds: 1 });
    const target = { chatId: "-100", chatType: "group" as const, threadId: "-100:5" };
    const r = await fileSender(make(kv))({ ...base, target, file: image });
    expect(tg.messages).toHaveLength(1);
    const m = tg.messages[0];
    expect(m).toMatchObject({
      chatId: -100,
      messageThreadId: 77,
      replyToMessageId: 5,
      file: { kind: "photo", name: "chart.png", contentType: "image/png" },
    });
    expect(new Uint8Array(m?.file?.data ?? [])).toEqual(png);
    expect(tg.calls.find((c) => c.method === "sendPhoto")?.params.reply_parameters).toEqual({
      message_id: 5,
      allow_sending_without_reply: true,
    });
    expect(r.messageId).toBe(`-100:${m?.messageId}`);
    expect(data.get(`thread/111/-100:${m?.messageId}`)).toBe("-100:5");
  });

  it("sends an image Telegram refuses as a photo once more as one document", async () => {
    tg.failNext("sendPhoto", {
      status: 400,
      description: "Bad Request: PHOTO_INVALID_DIMENSIONS",
    });
    warnings.length = 0;
    const r = await fileSender(make())({ ...base, target: dm, file: image });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]?.file).toMatchObject({ kind: "document", name: "chart.png" });
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
    expect(warnings).toHaveLength(1);
  });

  it("also falls back on IMAGE_PROCESS_FAILED, but not on other 400s", async () => {
    tg.failNext("sendPhoto", { status: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" });
    await fileSender(make())({ ...base, target: dm, file: image });
    expect(tg.messages[0]?.file?.kind).toBe("document");
    tg.messages.length = 0;
    tg.calls.length = 0;
    tg.failNext("sendPhoto", { status: 400, description: "Bad Request: chat not found" });
    const e = await sendErr(fileSender(make())({ ...base, target: dm, file: image }));
    expect(e).toMatchObject({ retryable: false, reason: "target_gone" });
    expect(tg.messages).toHaveLength(0);
    expect(tg.calls.filter((c) => c.method === "sendDocument")).toHaveLength(0);
  });

  it("never sends a file as a photo", async () => {
    const pngAsFile = { ...image, kind: "file" as const };
    await fileSender(make())({ ...base, target: dm, file: pngAsFile });
    expect(tg.calls.map((c) => c.method)).toEqual(["sendDocument"]);
    expect(tg.messages[0]?.file?.kind).toBe("document");
  });

  it("sends a file as a document with its name and no caption", async () => {
    const r = await fileSender(make())({ ...base, target: dm, file: pdf });
    expect(tg.messages).toHaveLength(1);
    expect(tg.messages[0]).toMatchObject({
      chatId: 42,
      text: "",
      file: { kind: "document", name: "report.pdf", contentType: "application/pdf" },
    });
    expect(tg.messages[0]?.messageThreadId).toBeUndefined();
    expect(tg.messages[0]?.replyToMessageId).toBeUndefined();
    expect(r.messageId).toBe(`42:${tg.messages[0]?.messageId}`);
  });

  it("maps 413 to too_large, a flood wait to retryable, a blocked bot to target_gone", async () => {
    tg.failNext("sendDocument", { status: 413, description: "Request Entity Too Large" });
    const big = await sendErr(fileSender(make())({ ...base, target: dm, file: pdf }));
    expect(big).toMatchObject({ retryable: false, reason: "too_large" });
    tg.failNext("sendDocument", { status: 429, description: "Too Many Requests", retryAfter: 4 });
    const limited = await sendErr(fileSender(make())({ ...base, target: dm, file: pdf }));
    expect(limited).toMatchObject({ retryable: true, retryAfterMs: 4000 });
    tg.failNext("sendDocument", {
      status: 403,
      description: "Forbidden: bot was blocked by the user",
    });
    const gone = await sendErr(fileSender(make())({ ...base, target: dm, file: pdf }));
    expect(gone).toMatchObject({ retryable: false, reason: "target_gone" });
    expect(tg.calls.filter((c) => c.method === "sendDocument")).toHaveLength(3);
  });

  it("a network failure is retryable and never names the token", async () => {
    const dead = createTelegramChannel({ fetch, apiUrl: "http://127.0.0.1:1", log });
    const e = await sendErr(fileSender(dead)({ ...base, target: dm, file: pdf }));
    expect(e.retryable).toBe(true);
    const printed = `${String(e)} ${JSON.stringify(e)} ${String(e.cause ?? "")} ${e.stack ?? ""}`;
    expect(printed).not.toContain(config.botToken);
    expect(printed).not.toContain("127.0.0.1");
  });

  it("still resolves when recording the thread fails", async () => {
    const kv = {
      get: async () => null,
      set: async () => {
        throw new Error("kv down");
      },
    } as unknown as Kv;
    const r = await fileSender(make(kv))({
      ...base,
      target: { chatId: "-100", chatType: "group", threadId: "-100:5" },
      file: pdf,
    });
    expect(r.messageId).toMatch(/^-100:\d+$/);
  });
});

describe("update", () => {
  it("edits the message text as HTML", async () => {
    const { messageId } = await make().send({ ...base, target: dm, message: { text: "a" } });
    await make().update({ ...base, target: dm, messageId, message: { text: "**b**" } });
    expect(tg.edits).toHaveLength(1);
    expect(tg.edits[0]?.text).toBe("<b>b</b>");
    const call = tg.calls.find((c) => c.method === "editMessageText");
    expect(call?.params).toMatchObject({
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });

  it("resolves on 'message is not modified'", async () => {
    const { messageId } = await make().send({ ...base, target: dm, message: { text: "a" } });
    tg.failNext("editMessageText", {
      status: 400,
      description:
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
    });
    await expect(
      make().update({ ...base, target: dm, messageId, message: { text: "a" } }),
    ).resolves.toBeUndefined();
  });

  it("throws a non-retryable too_large over the limit, without calling Telegram", async () => {
    const { messageId } = await make().send({ ...base, target: dm, message: { text: "a" } });
    tg.calls.length = 0;
    const e = await sendErr(
      make().update({
        ...base,
        target: dm,
        messageId,
        message: { text: "x".repeat(TEXT_LIMIT + 1) },
      }),
    );
    expect(e).toMatchObject({ retryable: false, reason: "too_large" });
    expect(tg.calls).toHaveLength(0);
  });

  it("card-only update edits to the card text and keyboard", async () => {
    const { messageId } = await make().send({ ...base, target: dm, message: { text: "a" } });
    await make().update({
      ...base,
      target: dm,
      messageId,
      message: { text: "", cards: [approval] },
    });
    expect(tg.edits[0]?.text).toContain("deploy");
    expect(tg.edits[0]?.replyMarkup).toBeDefined();
  });

  it("text-only update sends no reply_markup, which removes a keyboard", async () => {
    const { messageId } = await make().send({
      ...base,
      target: dm,
      message: { text: "", cards: [approval] },
    });
    tg.calls.length = 0;
    await make().update({ ...base, target: dm, messageId, message: { text: "done" } });
    const call = tg.calls.find((c) => c.method === "editMessageText");
    expect(call?.params).not.toHaveProperty("reply_markup");
  });

  it("updates a question card sent with the kernel's text to its answered state", async () => {
    const kv = memoryKv().kv;
    const text = "Your input is needed";
    const { messageId } = await make(kv).send({
      ...base,
      target: dm,
      message: { text, cards: [question("pending")] },
    });
    await make(kv).update({
      ...base,
      target: dm,
      messageId,
      message: { text, cards: [question("answered")] },
    });
    expect(tg.edits).toHaveLength(1);
    expect(tg.edits[0]?.text).toContain(text);
    expect(tg.edits[0]?.text).toContain("Answered");
    expect(buttonsOf(tg.edits[0])).toEqual([
      { text: "Open on web", url: "https://cap.example/c/2" },
    ]);
  });

  it("several cards are too_large without calling Telegram", async () => {
    const e = await sendErr(
      make().update({
        ...base,
        target: dm,
        messageId: "42:1",
        message: { text: "b", cards: [approval, { ...approval, id: "ap2" }] },
      }),
    );
    expect(e).toMatchObject({ retryable: false, reason: "too_large" });
    expect(tg.calls).toHaveLength(0);
  });

  it("re-edits a card without URL buttons when Telegram rejects one", async () => {
    tg.failNext("editMessageText", {
      status: 400,
      description: "Bad Request: BUTTON_URL_INVALID",
    });
    const { messageId } = await make().send({ ...base, target: dm, message: { text: "a" } });
    const card = { ...approval, state: "approved" as const, webUrl: "http://localhost:3000/c/1" };
    await make().update({ ...base, target: dm, messageId, message: { text: "", cards: [card] } });
    const edits = tg.calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(2);
    expect(edits[1]?.params).not.toHaveProperty("reply_markup");
    expect(tg.edits).toHaveLength(1);
    expect(tg.edits[0]?.text).toContain('<a href="http://localhost:3000/c/1">');
  });

  it("maps a gone chat to target_gone", async () => {
    tg.failNext("editMessageText", { status: 400, description: "Bad Request: chat not found" });
    const e = await sendErr(
      make().update({ ...base, target: dm, messageId: "42:1", message: { text: "a" } }),
    );
    expect(e.reason).toBe("target_gone");
  });
});

it("uses only the broker identity for the bot storage partition", async () => {
  const channel = directChannel({ log });
  const broker = {
    credentialPresent: { botToken: true },
    configVersion: "rotating",
    request: async () => {
      throw new Error("unexpected request");
    },
  } as unknown as ChannelBroker;
  await expect(channel.verify({ config, broker, signal: signal() })).rejects.toThrow(
    "public bot ID",
  );
  await expect(channel.verify({ config, signal: signal() })).rejects.toThrow("public bot ID");
});
