import type { ChannelCard } from "@capybara-hq/plugin-sdk";
import { isChannelSendError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { decodeActionValue, MULTI_FIELD, SUBMIT_NAME, VALUE_KEY } from "../src/actions.js";
import {
  CONTENT_BYTES_LIMIT,
  contentBytes,
  type LarkCard,
  PENDING_BUTTONS,
  renderSend,
  renderUpdate,
  TEXT_LIMIT,
} from "../src/cards.js";

type El = Record<string, unknown>;

/** 卡片里的全部组件（展开 column_set / column / form）。 */
function walk(card: LarkCard): El[] {
  const out: El[] = [];
  const visit = (els: unknown) => {
    for (const e of (els as El[] | undefined) ?? []) {
      out.push(e);
      if (Array.isArray(e.columns)) visit(e.columns);
      if (Array.isArray(e.elements)) visit(e.elements);
    }
  };
  visit((card.body as El).elements);
  return out;
}
const buttons = (card: LarkCard) => walk(card).filter((e) => e.tag === "button");
const label = (b: El) => (b.text as { content: string }).content;
const behavior = (b: El) => (b.behaviors as El[])[0] as El;
const actionOf = (b: El) => {
  const v = behavior(b).value as Record<string, string> | undefined;
  return v ? decodeActionValue(v[VALUE_KEY] as string) : null;
};
const markdown = (card: LarkCard) =>
  walk(card)
    .filter((e) => e.tag === "markdown")
    .map((e) => e.content as string)
    .join("\n");
const AT_TAG = /<\s*at[\s>/]/i;

const approval = (over: Partial<Extract<ChannelCard, { kind: "approval" }>> = {}): ChannelCard => ({
  kind: "approval",
  id: "apr_1",
  title: "Post an announcement",
  toolName: "post_announcement",
  appName: "Fake IM",
  agentName: "Helper",
  inputPreview: "Post announcement: Office closed on Friday",
  scopes: ["always", "once", "session"],
  expiresAt: "2026-10-20T10:00:00Z",
  state: "pending",
  webUrl: "https://cap.example/c/1",
  ...over,
});

const question = (multi: boolean, options: string[], allowOther = false): ChannelCard => ({
  kind: "question",
  id: "q_1",
  state: "pending",
  webUrl: "https://cap.example/c/1",
  form: {
    title: { zh: "选环境", en: "Pick an environment" },
    fields: [
      {
        key: "env",
        label: { zh: "环境", en: "Environment" },
        schema: { type: "string", enum: options },
        ...(multi && { multiSelect: true }),
        ...(allowOther && { allowOther: true }),
      },
    ],
  },
});

describe("renderSend: text", () => {
  it("one JSON 2.0 shared card with a markdown element and a summary", () => {
    const [card, ...rest] = renderSend({ text: "Hello **world**" }, "en", "d");
    expect(rest).toEqual([]);
    expect(card).toMatchObject({
      schema: "2.0",
      config: { update_multi: true, summary: { content: "Hello **world**" } },
      body: { elements: [{ tag: "markdown", content: "Hello **world**" }] },
    });
    expect(card && "header" in card).toBe(false);
  });

  it("forwarded cards are not interactive (enable_forward_interaction: false on every card)", () => {
    const cards = [
      ...renderSend({ text: "Hello" }, "en", "d"),
      ...renderSend({ text: "", cards: [approval()] }, "en", "g"),
      ...renderSend({ text: "", cards: [question(true, ["a", "b"])] }, "zh", "d"),
    ];
    for (const c of cards) {
      expect((c.config as Record<string, unknown>).enable_forward_interaction).toBe(false);
    }
  });

  it("an unknown locale falls back to English everywhere (cards, labels, phrases)", () => {
    const loc = "fr" as unknown as "en";
    const cards = [
      ...renderSend({ text: "", cards: [approval()] }, loc, "g"),
      ...renderSend({ text: "", cards: [question(false, ["a"])] }, loc, "d"),
      ...renderSend(
        { text: "", cards: [{ kind: "connect", appName: "X", url: "https://x.example" }] },
        loc,
        "d",
      ),
    ];
    const [a, q, c] = cards as [LarkCard, LarkCard, LarkCard];
    expect(a.header).toMatchObject({ title: { content: "Approval: Post an announcement" } });
    expect(buttons(a).map(label)).toContain("Approve once");
    expect(q.header).toMatchObject({ title: { content: "Question: Pick an environment" } });
    expect(markdown(c)).toContain("**X** needs to be connected.");
  });

  it("empty text still renders something", () => {
    expect(markdown(renderSend({ text: "  " }, "en", "d")[0] as LarkCard)).toBe("…");
  });

  it("splits long text across several cards, each within limits", () => {
    const text = Array.from(
      { length: 400 },
      (_, i) => `Paragraph ${i}: ${"word ".repeat(10)}`,
    ).join("\n");
    const cards = renderSend({ text }, "en", "d");
    expect(cards.length).toBeGreaterThan(1);
    for (const c of cards) {
      expect(markdown(c).length).toBeLessThanOrEqual(TEXT_LIMIT);
      expect(contentBytes(c)).toBeLessThanOrEqual(CONTENT_BYTES_LIMIT);
    }
  });

  it("worst-case characters still fit the 30 KB request limit", () => {
    const text = '"\\<&😀中'.repeat(4000);
    for (const c of renderSend({ text }, "en", "d")) {
      expect(contentBytes(c)).toBeLessThanOrEqual(CONTENT_BYTES_LIMIT);
    }
  });

  it("model text cannot ping all, also not via the summary or card fields", () => {
    const evil = "<at id=all></at> @all";
    const cards = renderSend(
      {
        text: evil,
        cards: [approval({ title: evil, agentName: evil, inputPreview: evil, toolName: evil })],
      },
      "en",
      "g",
    );
    for (const c of cards) expect(JSON.stringify(c)).not.toMatch(AT_TAG);
  });
});

describe("renderSend: approval card", () => {
  it("en: header, fields, preview, one button per scope (ordered) + deny + web link", () => {
    const [card] = renderSend({ text: "Approve?", cards: [approval()] }, "en", "g");
    if (!card) throw new Error("no card");
    expect(card.header).toMatchObject({
      title: { tag: "plain_text", content: "Approval: Post an announcement" },
      template: "orange",
    });
    const md = markdown(card);
    expect(md).toContain("Approve?");
    expect(md).toContain("Fake IM / post\\_announcement");
    expect(md).toContain("Helper");
    expect(md).toContain("**Summary**: Post announcement: Office closed on Friday");
    expect(md).not.toContain("```");
    expect(md).toContain("2026-10-20T10:00:00Z");
    const bs = buttons(card);
    expect(bs.map(label)).toEqual([
      "Approve once",
      "Approve for this session",
      "Always approve",
      "Deny",
      "Open on web",
    ]);
    expect(bs.map((b) => b.type)).toEqual(["primary", "default", "default", "danger", "default"]);
    expect(bs.slice(0, 4).map(actionOf)).toEqual([
      { k: "a", chat: "g", id: "apr_1", action: "approve", scope: "once" },
      { k: "a", chat: "g", id: "apr_1", action: "approve", scope: "session" },
      { k: "a", chat: "g", id: "apr_1", action: "approve", scope: "always" },
      { k: "a", chat: "g", id: "apr_1", action: "deny" },
    ]);
    expect(behavior(bs[4] as El)).toEqual({
      type: "open_url",
      default_url: "https://cap.example/c/1",
    });
    expect(card.config).toMatchObject({ summary: { content: "Approve?" } });
  });

  it("zh labels and the DM chat flag", () => {
    const [card] = renderSend({ text: "", cards: [approval({ scopes: ["once"] })] }, "zh", "d");
    if (!card) throw new Error("no card");
    expect(card.header).toMatchObject({ title: { content: "审批：Post an announcement" } });
    expect(buttons(card).map(label)).toEqual(["批准一次", "拒绝", "在网页上打开"]);
    expect(actionOf(buttons(card)[0] as El)).toMatchObject({ chat: "d" });
    expect(card.config).toMatchObject({ summary: { content: "审批：Post an announcement" } });
    expect(markdown(card)).toContain("**摘要**：Post announcement: Office closed on Friday");
  });

  it("the summary is plain escaped text: no Markdown, links or code from model-controlled values", () => {
    const evil = "**bold** [x](https://evil.example) `code` <b>&";
    const [card] = renderSend({ text: "", cards: [approval({ inputPreview: evil })] }, "en", "g");
    const md = markdown(card as LarkCard);
    expect(md).toContain(
      "**Summary**: \\*\\*bold\\*\\* \\[x\\]\\(https://evil.example\\) \\`code\\` &#60;b\\>&#38;",
    );
  });

  it("decided: state shown with who decided, no action buttons, only a details link", () => {
    const [card] = renderSend(
      { text: "", cards: [approval({ state: "approved", decidedBy: "Alice *A*" })] },
      "en",
      "g",
    );
    if (!card) throw new Error("no card");
    expect(card.header).toMatchObject({ template: "green" });
    expect(markdown(card)).toContain("Status: Approved (Alice \\*A\\*)");
    expect(buttons(card).map(label)).toEqual(["Details"]);
    const [denied] = renderSend({ text: "", cards: [approval({ state: "denied" })] }, "zh", "g");
    expect(denied?.header).toMatchObject({ template: "red" });
    expect(markdown(denied as LarkCard)).toContain("状态：已拒绝");
  });

  it("a denied card shows the person's reason, escaped", () => {
    const [card] = renderSend(
      { text: "", cards: [approval({ state: "denied", denyReason: "Not *this* one" })] },
      "en",
      "g",
    );
    expect(markdown(card as LarkCard)).toContain("Reason: Not \\*this\\* one");
    const [approved] = renderSend(
      { text: "", cards: [approval({ state: "approved", denyReason: "x" })] },
      "en",
      "g",
    );
    expect(markdown(approved as LarkCard)).not.toContain("Reason");
  });

  it("does not repeat a text identical to the card title", () => {
    const [card] = renderSend({ text: "Post an announcement", cards: [approval()] }, "en", "g");
    expect(markdown(card as LarkCard).split("Post an announcement").length - 1).toBe(0);
  });

  it("truncates a huge summary and keeps the card within the size limit", () => {
    const [card] = renderSend(
      { text: "", cards: [approval({ inputPreview: `${"```".repeat(10)}${"x".repeat(50_000)}` })] },
      "en",
      "g",
    );
    if (!card) throw new Error("no card");
    expect(contentBytes(card)).toBeLessThanOrEqual(CONTENT_BYTES_LIMIT);
    const md = markdown(card);
    expect(md).not.toMatch(/^```/m);
    expect(md).toContain("…");
  });

  it("an over-long card id falls back to the web link only", () => {
    const [card] = renderSend({ text: "", cards: [approval({ id: "x".repeat(3000) })] }, "en", "g");
    expect(buttons(card as LarkCard).map(label)).toEqual(["Open on web"]);
  });
});

const confirm = (): ChannelCard => ({
  kind: "question",
  id: "q_1",
  state: "pending",
  webUrl: "https://cap.example/c/1",
  form: {
    title: { zh: "浏览器交接", en: "Browser handoff" },
    body: { zh: "完成登录后确认", en: "Finish the login, then confirm" },
    fields: [
      {
        key: "done",
        label: "Done",
        required: true,
        schema: { type: "boolean" },
        choices: [
          { value: true, label: { zh: "完成", en: "Done" } },
          { value: false, label: { zh: "取消", en: "Cancel" } },
        ],
      },
    ],
  },
});

describe("renderSend: question choices and body", () => {
  it("one button per choice, the first primary, and the body text", () => {
    const [card] = renderSend({ text: "", cards: [confirm()] }, "en", "d");
    if (!card) throw new Error("no card");
    const bs = buttons(card);
    expect(bs.map(label)).toEqual(["Done", "Cancel", "Answer on the web"]);
    expect(bs[0]?.type).toBe("primary");
    expect(bs[1]?.type).toBe("default");
    expect(actionOf(bs[0] as El)).toEqual({
      k: "q",
      chat: "d",
      id: "q_1",
      key: "done",
      value: true,
    });
    expect(JSON.stringify(card)).toContain("Finish the login, then confirm");
  });
});

describe("renderSend: question card", () => {
  it("single choice inline: one button per option", () => {
    const [card] = renderSend({ text: "", cards: [question(false, ["dev", "prod"])] }, "en", "d");
    if (!card) throw new Error("no card");
    expect(card.header).toMatchObject({ title: { content: "Question: Pick an environment" } });
    const bs = buttons(card);
    expect(bs.map(label)).toEqual(["dev", "prod", "Answer on the web"]);
    expect(actionOf(bs[1] as El)).toEqual({
      k: "q",
      chat: "d",
      id: "q_1",
      key: "env",
      value: "prod",
    });
  });

  it("multi choice inline: form with a multi-select and a submit button", () => {
    const [card] = renderSend({ text: "", cards: [question(true, ["a", "b", "c"])] }, "zh", "g");
    if (!card) throw new Error("no card");
    const els = walk(card);
    const form = els.find((e) => e.tag === "form");
    expect(form).toBeDefined();
    const select = els.find((e) => e.tag === "multi_select_static");
    expect(select).toMatchObject({
      name: MULTI_FIELD,
      options: [
        { text: { tag: "plain_text", content: "a" }, value: "0" },
        { text: { tag: "plain_text", content: "b" }, value: "1" },
        { text: { tag: "plain_text", content: "c" }, value: "2" },
      ],
    });
    const submit = buttons(card).find((b) => b.name === SUBMIT_NAME);
    expect(submit).toMatchObject({ form_action_type: "submit", text: { content: "提交" } });
    expect(actionOf(submit as El)).toEqual({
      k: "m",
      chat: "g",
      id: "q_1",
      key: "env",
      options: ["a", "b", "c"],
    });
  });

  it("not renderable inline → web link only", () => {
    const [card] = renderSend({ text: "", cards: [question(false, ["a", "b"], true)] }, "en", "d");
    expect(buttons(card as LarkCard).map(label)).toEqual(["Answer on the web"]);
  });

  const replying = (card: ChannelCard, textReply: "plain" | "mention"): ChannelCard =>
    ({ ...card, textReply }) as ChannelCard;

  it("allowOther with a text reply: option buttons, no Other button, and the hint", () => {
    const c = replying(question(false, ["a", "b"], true), "plain");
    const [card] = renderSend({ text: "", cards: [c] }, "en", "d");
    expect(buttons(card as LarkCard).map(label)).toEqual(["a", "b", "Answer on the web"]);
    expect(markdown(card as LarkCard)).toContain("You can also just reply with text");
  });

  it("without a text reply: no hint", () => {
    const [card] = renderSend({ text: "", cards: [question(false, ["a", "b"])] }, "en", "d");
    expect(markdown(card as LarkCard)).not.toContain("reply with text");
  });

  it("multi-select with allowOther and a text reply: the multi-select form, mention hint (zh)", () => {
    const c = replying(question(true, ["a", "b", "c"], true), "mention");
    const [card] = renderSend({ text: "", cards: [c] }, "zh", "g");
    const select = walk(card as LarkCard).find((e) => e.tag === "multi_select_static");
    expect(select?.options).toHaveLength(3);
    expect(buttons(card as LarkCard).map(label)).toEqual(["提交", "到网页上回答"]);
    expect(markdown(card as LarkCard)).toContain("也可以在本话题 @我 回复文字");
  });

  it("skipped: its state label, grey header, no inputs and no hint", () => {
    const c = { ...replying(question(false, ["a"]), "plain"), state: "skipped" } as ChannelCard;
    const [card] = renderSend({ text: "", cards: [c] }, "zh", "d");
    expect(card?.header).toMatchObject({ template: "grey" });
    expect(markdown(card as LarkCard)).toContain("已跳过（已直接回复）");
    expect(markdown(card as LarkCard)).not.toContain("也可以直接回复文字");
    expect(buttons(card as LarkCard).map(label)).toEqual(["详情"]);
  });

  it("woken (a watched wait ended): 等待已结束 / Wait ended, grey header, no inputs", () => {
    const c = { ...question(false, ["a"]), state: "woken" } as unknown as ChannelCard;
    const [zh] = renderSend({ text: "", cards: [c] }, "zh", "d");
    expect(zh?.header).toMatchObject({ template: "grey" });
    expect(markdown(zh as LarkCard)).toContain("等待已结束");
    expect(buttons(zh as LarkCard).map(label)).toEqual(["详情"]);
    const [en] = renderSend({ text: "", cards: [c] }, "en", "d");
    expect(markdown(en as LarkCard)).toContain("Wait ended");
  });

  it("an unknown future state shows its name, never undefined", () => {
    const c = { ...question(false, ["a"]), state: "withdrawn" } as unknown as ChannelCard;
    const [card] = renderSend({ text: "", cards: [c] }, "en", "d");
    expect(markdown(card as LarkCard)).toContain("withdrawn");
    expect(JSON.stringify(card)).not.toContain("undefined");
    expect(card?.header).toMatchObject({ template: "grey" });
  });

  it("answered: status + summary, details link", () => {
    const c = { ...question(false, ["a"]), state: "answered", answerSummary: "a" } as ChannelCard;
    const [card] = renderSend({ text: "", cards: [c] }, "en", "d");
    expect(markdown(card as LarkCard)).toContain("Status: Answered");
    expect(markdown(card as LarkCard)).toContain("Answer: a");
    expect(buttons(card as LarkCard).map(label)).toEqual(["Details"]);
  });
});

describe("renderSend: connect / bind cards and links", () => {
  it("connect and bind render link buttons", () => {
    const [c1] = renderSend(
      {
        text: "",
        cards: [{ kind: "connect", appName: "GitHub", url: "https://cap.example/connect" }],
      },
      "en",
      "d",
    );
    expect(markdown(c1 as LarkCard)).toContain("**GitHub** needs to be connected.");
    expect(behavior(buttons(c1 as LarkCard)[0] as El)).toEqual({
      type: "open_url",
      default_url: "https://cap.example/connect",
    });
    const [c2] = renderSend(
      {
        text: "Please link your account.",
        cards: [
          { kind: "bind", url: "https://cap.example/bind/x", text: "Please link your account." },
        ],
      },
      "zh",
      "d",
    );
    expect(buttons(c2 as LarkCard).map(label)).toEqual(["绑定账号"]);
    expect(markdown(c2 as LarkCard).split("Please link your account.").length - 1).toBe(1);
  });

  it("only http(s) links become buttons; others are shown as plain text", () => {
    for (const url of ["javascript:alert(1)", "ftp://x.example/a", "lark://open"]) {
      const [c] = renderSend(
        { text: "", cards: [{ kind: "connect", appName: "X", url }] },
        "en",
        "d",
      );
      expect(buttons(c as LarkCard)).toEqual([]);
      expect(markdown(c as LarkCard)).toContain("Connect:");
    }
  });
});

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
  pending: [{ text: "Approve: send the report", url: "https://cap.example/c/1#apr_1" }],
  url: "https://cap.example/c/1",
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
  url: "https://cap.example/c/1",
  urlText: "See the full process on the web",
};

describe("renderSend: progress card", () => {
  it("renders a running progress card", () => {
    const [c] = renderSend({ text: "", cards: [progress()] }, "en", "d");
    const card = c as LarkCard;
    expect(card.header).toEqual({
      title: { tag: "plain_text", content: "Working · Elapsed 0:42" },
      template: "blue",
    });
    const text = markdown(card);
    expect(text).toContain("Reading the **invoices** now");
    expect(text).toContain("\\[x\\] Plan");
    expect(text).toContain("```\nRead invoice-1.pdf\nBash ls -la\n```");
    expect(buttons(card).map(label)).toEqual([
      "Approve: send the report",
      "See the full process on the web",
    ]);
    expect(buttons(card).map((b) => behavior(b).default_url)).toEqual([
      "https://cap.example/c/1#apr_1",
      "https://cap.example/c/1",
    ]);
    // the update path renders the same card
    expect(renderUpdate({ text: "", cards: [progress()] }, "en", "d")).toEqual(card);
  });

  it("renders a finished one: only the fields it carries, green head", () => {
    const [c] = renderSend(
      {
        text: "",
        cards: [FINISHED],
      },
      "en",
      "d",
    );
    const card = c as LarkCard;
    expect(card.header).toMatchObject({ template: "green" });
    expect(markdown(card)).not.toContain("```");
    expect(buttons(card).map(label)).toEqual(["See the full process on the web"]);
  });

  it("steps never become links or mentions", () => {
    const steps = [
      "Fetch https://evil.example/x",
      "[click](https://evil.example/y)",
      "<at id=all></at>",
    ];
    const [c] = renderSend({ text: "", cards: [progress({ steps })] }, "en", "d");
    const text = markdown(c as LarkCard);
    expect(text).not.toContain("https://evil.example");
    expect(text).not.toContain("](");
    expect(text).not.toMatch(AT_TAG);
    expect(
      buttons(c as LarkCard).some((b) => String(behavior(b).default_url).includes("evil")),
    ).toBe(false);
  });

  it("steps that are only whitespace draw no code block", () => {
    const [c] = renderSend({ text: "", cards: [progress({ steps: ["  ", "\n\t"] })] }, "en", "d");
    expect(markdown(c as LarkCard)).not.toContain("```");
    const [d] = renderSend(
      { text: "", cards: [progress({ steps: [" ", "Read a.pdf"] })] },
      "en",
      "d",
    );
    expect(markdown(d as LarkCard)).toContain("```\nRead a.pdf\n```");
  });

  it(`at most ${PENDING_BUTTONS} pending buttons; the rest are counted in one line`, () => {
    const pending = Array.from({ length: PENDING_BUTTONS + 3 }, (_, i) => ({
      text: `Approve ${i}`,
      url: `https://cap.example/c/1#apr_${i}`,
    }));
    const [c] = renderSend({ text: "", cards: [progress({ pending })] }, "en", "d");
    const labels = buttons(c as LarkCard).map(label);
    expect(labels).toHaveLength(PENDING_BUTTONS + 1);
    expect(labels.at(-1)).toBe("See the full process on the web");
    expect(markdown(c as LarkCard)).toContain("and 3 more waiting on the web");
    const [z] = renderSend({ text: "", cards: [progress({ pending })] }, "zh", "d");
    expect(markdown(z as LarkCard)).toContain("另有 3 项待处理，请到网页查看");
  });

  it("an unknown card kind falls back to text and never throws", () => {
    const future = { kind: "future", title: "x" } as unknown as ChannelCard;
    const [c] = renderSend({ text: "hi", cards: [future] }, "en", "d");
    expect(walk(c as LarkCard).length).toBeGreaterThan(0);
  });
});

describe("renderUpdate", () => {
  it("returns the single card", () => {
    expect(markdown(renderUpdate({ text: "x" }, "en", "d"))).toBe("x");
  });

  it("text that needs more than one message → non-retryable too_large", () => {
    let err: unknown;
    try {
      renderUpdate({ text: "y".repeat(TEXT_LIMIT * 2) }, "en", "d");
    } catch (e) {
      err = e;
    }
    expect(isChannelSendError(err)).toBe(true);
    expect(err).toMatchObject({ retryable: false, reason: "too_large" });
  });
});

it.each([
  ["en", "Review request", "Fill in details", "Open on web", "Link account"],
  ["zh", "审阅请求", "填写信息", "在网页打开", "绑定账号"],
] as const)("labels links by purpose in %s", (locale, review, input, open, bind) => {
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
    const [post] = renderSend({ text: "Open", cards: [card] }, locale, "d");
    expect(buttons(post as LarkCard).map(label)).toEqual([expected]);
  }
});
