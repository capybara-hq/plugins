import type { ChannelCard } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { cardTokenStore } from "../src/actions.js";
import { renderCards } from "../src/cards.js";
import type { Kv } from "../src/threads.js";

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

const approval = (
  patch: Partial<Extract<ChannelCard, { kind: "approval" }>> = {},
): ChannelCard => ({
  kind: "approval",
  id: "ap1",
  title: "Run <b>deploy</b>",
  toolName: "deploy",
  agentName: "Bot <i>X</i>",
  inputPreview: "{}",
  scopes: ["once", "session", "always"],
  expiresAt: "2026-11-09T00:00:00Z",
  state: "pending",
  webUrl: "https://cap.example/c/1",
  ...patch,
});
const question = (
  patch: {
    multiSelect?: boolean;
    allowOther?: boolean;
    options?: string[];
    textReply?: "plain" | "mention";
  } = {},
): ChannelCard => ({
  kind: "question",
  id: "q1",
  state: "pending",
  webUrl: "https://cap.example/c/2",
  ...(patch.textReply && { textReply: patch.textReply }),
  form: {
    title: "Pick one",
    fields: [
      {
        key: "env",
        label: "Env",
        schema: { type: "string", enum: patch.options ?? ["dev", "prod"] },
        ...(patch.multiSelect && { multiSelect: true }),
        ...(patch.allowOther && { allowOther: true }),
      },
    ],
  },
});

const warnings: { msg: string; fields: unknown }[] = [];
const log = {
  info() {},
  warn: (msg: string, fields?: unknown) => void warnings.push({ msg, fields }),
  error() {},
};

const setup = () => {
  const m = memoryKv();
  return { ...m, tokens: cardTokenStore(m.kv, "999") };
};
const buttons = (p: { replyMarkup?: { inline_keyboard: unknown[][] } }) =>
  (p.replyMarkup?.inline_keyboard ?? []).flat() as {
    text: string;
    callback_data?: string;
    url?: string;
  }[];

describe("renderCards", () => {
  it("pending approval: one callback button per scope, deny and a web link", async () => {
    const { tokens, data } = setup();
    const [p] = await renderCards([approval()], "en", tokens, log);
    const b = buttons(p as never);
    expect(b.map((x) => x.text)).toEqual([
      "Approve once",
      "Approve for session",
      "Always approve",
      "Deny",
      "Open on web",
    ]);
    for (const x of b.slice(0, 4)) {
      expect(x.callback_data).toMatch(/^cb:[A-Za-z0-9_-]{16}$/);
      expect(Buffer.byteLength(x.callback_data ?? "")).toBeLessThanOrEqual(64);
    }
    expect(b[4]?.url).toBe("https://cap.example/c/1");
    const stored = [...data.values()].map((v) => JSON.parse(v));
    expect(stored).toContainEqual({
      cardKind: "approval",
      cardId: "ap1",
      action: "approve",
      scope: "session",
    });
    expect(stored).toContainEqual({ cardKind: "approval", cardId: "ap1", action: "deny" });
  });

  it("zh labels, and only the offered scopes", async () => {
    const [p] = await renderCards([approval({ scopes: ["once"] })], "zh", setup().tokens, log);
    expect(buttons(p as never).map((x) => x.text)).toEqual(["批准一次", "拒绝", "在网页上查看"]);
  });

  it("decided approval: state line plus a web link only", async () => {
    const [p] = await renderCards([approval({ state: "approved" })], "en", setup().tokens, log);
    expect(buttons(p as never).map((x) => x.text)).toEqual(["Open on web"]);
    expect(p?.html).toContain("Approved");
  });

  it("escapes model-controlled names and drops the link line", async () => {
    const [p] = await renderCards([approval()], "en", setup().tokens, log);
    expect(p?.html).not.toContain("<b>deploy");
    expect(p?.html).toContain("&lt;b&gt;deploy&lt;/b&gt;");
    expect(p?.html).toContain("&lt;i&gt;X&lt;/i&gt;");
    expect(p?.html).not.toContain("cap.example");
  });

  it("single-select question: one button per option and a web link", async () => {
    const { tokens, data } = setup();
    const [p] = await renderCards([question()], "en", tokens, log);
    const b = buttons(p as never);
    expect(b.map((x) => x.text)).toEqual(["dev", "prod", "Open on web"]);
    expect(b[0]?.callback_data).toMatch(/^cb:/);
    expect([...data.values()].map((v) => JSON.parse(v))).toContainEqual({
      cardKind: "question",
      cardId: "q1",
      action: "answer",
      answer: { env: "prod" },
    });
  });

  it("choices: one button per choice answering with the value, and the body in the text", async () => {
    const { tokens, data } = setup();
    const card: ChannelCard = {
      kind: "question",
      id: "q9",
      state: "pending",
      webUrl: "https://cap.example/c/9",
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
    };
    const [p] = await renderCards([card], "en", tokens, log);
    expect(buttons(p as never).map((x) => x.text)).toEqual(["Done", "Cancel", "Open on web"]);
    expect(p?.html).toContain("Finish the login, then confirm");
    expect([...data.values()].map((v) => JSON.parse(v))).toContainEqual({
      cardKind: "question",
      cardId: "q9",
      action: "answer",
      answer: { done: false },
    });
  });

  it("multi-select, allowOther and over-long questions give a URL button only", async () => {
    for (const c of [
      question({ multiSelect: true }),
      question({ allowOther: true }),
      question({ options: ["a", "b", "c", "d", "e", "f"] }),
    ]) {
      const { tokens, data } = setup();
      const [p] = await renderCards([c], "en", tokens, log);
      const b = buttons(p as never);
      expect(b).toEqual([{ text: "Open on web", url: "https://cap.example/c/2" }]);
      expect(data.size).toBe(0);
    }
  });

  it("allowOther with a text reply: option buttons, no Other button, and the hint", async () => {
    const { tokens } = setup();
    const [p] = await renderCards(
      [question({ allowOther: true, textReply: "plain" })],
      "en",
      tokens,
      log,
    );
    expect(buttons(p as never).map((x) => x.text)).toEqual(["dev", "prod", "Open on web"]);
    expect(p?.html).toContain("You can also just reply with text");
    // The link line before the hint still becomes the URL button.
    expect(p?.html).not.toContain("cap.example");
    expect(p?.withoutUrlButtons?.html).toContain('href="https://cap.example/c/2"');
    expect(p?.withoutUrlButtons?.html).toContain("You can also just reply with text");
  });

  it("mention hint in zh", async () => {
    const [p] = await renderCards([question({ textReply: "mention" })], "zh", setup().tokens, log);
    expect(p?.html).toContain("也可以在本话题 @我 回复文字");
  });

  it("multi-select with allowOther and a text reply: still only the web link, plus the hint", async () => {
    const { tokens, data } = setup();
    const [p] = await renderCards(
      [question({ multiSelect: true, allowOther: true, textReply: "plain" })],
      "en",
      tokens,
      log,
    );
    expect(buttons(p as never)).toEqual([{ text: "Open on web", url: "https://cap.example/c/2" }]);
    expect(data.size).toBe(0);
    expect(p?.html).toContain("You can also just reply with text");
  });

  it("skipped question: its state label, no option buttons and no hint", async () => {
    const c = { ...question({ textReply: "plain" }), state: "skipped" } as ChannelCard;
    const [p] = await renderCards([c], "zh", setup().tokens, log);
    expect(buttons(p as never).map((x) => x.text)).toEqual(["在网页上查看"]);
    expect(p?.html).toContain("已跳过（已直接回复）");
    expect(p?.html).not.toContain("也可以直接回复文字");
  });

  it("answered question has no option buttons", async () => {
    const c = { ...question(), state: "answered" } as ChannelCard;
    const [p] = await renderCards([c], "en", setup().tokens, log);
    expect(buttons(p as never).map((x) => x.text)).toEqual(["Open on web"]);
  });

  it("connect and bind cards are a URL button", async () => {
    const [c, b] = await renderCards(
      [
        { kind: "connect", appName: "Jira <x>", url: "https://x.example/auth?a=1&b=2" },
        { kind: "bind", url: "https://cap.example/bind", text: "Link your <account>" },
      ],
      "en",
      setup().tokens,
      log,
    );
    expect(buttons(c as never)).toEqual([
      { text: "Connect", url: "https://x.example/auth?a=1&b=2" },
    ]);
    expect(c?.html).toContain("Jira &lt;x&gt;");
    expect(c?.html).not.toContain("x.example");
    expect(buttons(b as never)).toEqual([
      { text: "Link account", url: "https://cap.example/bind" },
    ]);
    expect(b?.html).toContain("&lt;account&gt;");
    expect(b?.html).not.toContain("cap.example");
  });

  it("a non-http(s) url gets no button but the card still renders", async () => {
    const [p] = await renderCards(
      [approval({ state: "approved", webUrl: "javascript:alert(1)" })],
      "en",
      setup().tokens,
      log,
    );
    expect(p?.replyMarkup).toBeUndefined();
    expect(p?.html).toContain("Approved");
    expect(p?.html).not.toContain("javascript");
    const [b] = await renderCards(
      [{ kind: "bind", url: "tg://user?id=1", text: "Link" }],
      "en",
      setup().tokens,
      log,
    );
    expect(b?.replyMarkup).toBeUndefined();
  });

  it("without a kv only URL buttons are rendered, and each left-out button is logged", async () => {
    const tokens = cardTokenStore(undefined, "999");
    warnings.length = 0;
    const [a, q] = await renderCards([approval(), question()], "en", tokens, log);
    expect(buttons(a as never)).toEqual([{ text: "Open on web", url: "https://cap.example/c/1" }]);
    expect(buttons(q as never)).toEqual([{ text: "Open on web", url: "https://cap.example/c/2" }]);
    // 3 scopes + deny on the approval, 2 options on the question.
    expect(warnings).toHaveLength(6);
    expect(warnings[0]?.fields).toEqual({ cardKind: "approval", cardId: "ap1" });
    expect(warnings[5]?.fields).toEqual({ cardKind: "question", cardId: "q1" });
  });

  it("offers each card without URL buttons, its link kept in the text", async () => {
    const [a, c] = await renderCards(
      [approval(), { kind: "connect", appName: "Jira", url: "http://localhost:3000/auth?a=1&b=2" }],
      "en",
      setup().tokens,
      log,
    );
    const fa = a?.withoutUrlButtons;
    expect(buttons(fa as never).map((x) => x.text)).toEqual([
      "Approve once",
      "Approve for session",
      "Always approve",
      "Deny",
    ]);
    expect(fa?.html.startsWith(a?.html ?? "-")).toBe(true);
    expect(fa?.html).toContain('<a href="https://cap.example/c/1">https://cap.example/c/1</a>');
    const fc = c?.withoutUrlButtons;
    expect(fc?.replyMarkup).toBeUndefined();
    expect(fc?.html).toContain(
      '<a href="http://localhost:3000/auth?a=1&amp;b=2">http://localhost:3000/auth?a=1&amp;b=2</a>',
    );
  });

  it("a card without URL buttons has no such alternative", async () => {
    const [p] = await renderCards(
      [approval({ state: "approved", webUrl: "javascript:alert(1)" })],
      "en",
      setup().tokens,
      log,
    );
    expect(p?.withoutUrlButtons).toBeUndefined();
  });
});

const WEB = "https://cap.example/c/1";
const progress = (
  over: Partial<Extract<ChannelCard, { kind: "progress" }>> = {},
): Extract<ChannelCard, { kind: "progress" }> => ({
  kind: "progress",
  state: "running",
  title: "Working",
  meta: "Elapsed 0:42",
  status: "Reading the **invoices** now",
  pinned: "Todo list updated (2 items):\n[x] Plan\n[>] Building",
  steps: ["Read invoice-1.pdf", "Bash ls -la"],
  pending: [{ text: "Approve: send the report", url: `${WEB}#apr_1` }],
  url: WEB,
  urlText: "See the full process on the web",
  ...over,
});
const FINISHED: ChannelCard = {
  kind: "progress",
  state: "finished",
  title: "Worked for 2m 43s",
  meta: "12 tools",
  steps: [],
  pending: [],
  url: WEB,
  urlText: "See the full process on the web",
};

describe("renderCards: progress card", () => {
  it("renders a running progress card", async () => {
    const [p] = await renderCards([progress()], "en", setup().tokens, log);
    expect(p?.html).toBe(
      [
        "<b>Working</b> · Elapsed 0:42",
        "Reading the <b>invoices</b> now",
        "Todo list updated (2 items):\n[x] Plan\n[&gt;] Building",
        "<pre>Read invoice-1.pdf\nBash ls -la</pre>",
      ].join("\n"),
    );
    expect(buttons(p as never).map((b) => [b.text, b.url])).toEqual([
      ["Approve: send the report", `${WEB}#apr_1`],
      ["See the full process on the web", WEB],
    ]);
    // when Telegram rejects the URL buttons, the links move into the text
    expect(p?.withoutUrlButtons?.html).toContain(
      `See the full process on the web: <a href="${WEB}">${WEB}</a>`,
    );
    expect(p?.withoutUrlButtons?.replyMarkup).toBeUndefined();
  });

  it("renders a finished one: only the fields it carries", async () => {
    const [p] = await renderCards([FINISHED], "en", setup().tokens, log);
    expect(p?.html).toBe("<b>Worked for 2m 43s</b> · 12 tools");
    expect(buttons(p as never).map((b) => b.text)).toEqual(["See the full process on the web"]);
  });

  it("steps never become links or mentions", async () => {
    const steps = ["Fetch https://evil.example/x", '<a href="https://evil.example">x</a> @admin'];
    const [p] = await renderCards([progress({ steps })], "en", setup().tokens, log);
    const pre = p?.html.slice(p.html.indexOf("<pre>")) ?? "";
    expect(pre).toBe(
      '<pre>Fetch https://evil.example/x\n&lt;a href="https://evil.example"&gt;x&lt;/a&gt; @admin</pre>',
    );
    expect(p?.html).not.toContain('<a href="https://evil');
    expect(buttons(p as never).some((b) => b.url?.includes("evil"))).toBe(false);
    expect(p?.withoutUrlButtons?.html).not.toContain('<a href="https://evil');
  });

  it("steps that are only whitespace draw no pre block", async () => {
    const [p] = await renderCards([progress({ steps: ["  ", "\n\t"] })], "en", setup().tokens, log);
    expect(p?.html).not.toContain("<pre>");
    const [q] = await renderCards(
      [progress({ steps: [" ", "Read a.pdf"] })],
      "en",
      setup().tokens,
      log,
    );
    expect(q?.html).toContain("<pre>Read a.pdf</pre>");
  });

  it("an unknown card kind falls back to text and never throws", async () => {
    const future = { kind: "future", title: "x" } as unknown as ChannelCard;
    const [p] = await renderCards([future], "en", setup().tokens, log);
    expect(typeof p?.html).toBe("string");
    expect(p?.replyMarkup).toBeUndefined();
  });
});

it.each([
  ["en", "Review request", "Fill in details", "Open on web", "Link account"],
  ["zh", "审阅请求", "填写信息", "在网页打开", "绑定账号"],
] as const)("labels links by purpose in %s", async (locale, review, input, open, bind) => {
  const url = "https://cap.example/open";
  const link = { kind: "bind", text: "Open", url } as const;
  const reviewLink = { ...link, purpose: "review" } as const;
  const inputLink = { ...link, purpose: "input" } as const;
  const openLink = { ...link, purpose: "open" } as const;
  for (const [card, expected] of [
    [reviewLink, review],
    [inputLink, input],
    [openLink, open],
    [link, bind],
  ] as const) {
    const [post] = await renderCards([card], locale, setup().tokens, log);
    expect(post?.replyMarkup?.inline_keyboard.flat()).toEqual([{ text: expected, url }]);
  }
});
