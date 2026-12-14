import {
  type ChannelCard,
  ChannelSendError,
  type OutboundMessage,
  questionBody,
  questionChoiceButtons,
  questionRenderableInline,
  questionStateLabel,
  questionTextReplyHint,
  renderCardAsText,
} from "@capybara-hq/plugin-sdk";
import {
  encodeActionValue,
  MULTI_SELECT_ACTION,
  MULTI_SUBMIT_ACTION,
  multiBlockId,
} from "./actions.js";
import { markdownToMrkdwn, splitMrkdwn } from "./mrkdwn.js";
import { tableBlocks } from "./table-block.js";
import { segmentTables, tableToListMarkdown } from "./tables.js";

/**
 * 消息与卡片 → Slack 消息（`text` + Block Kit `blocks`）。Slack 的限制（2026-10-20 查阅）：
 * - `text`：chat.update 不得超过 4000 字符（`msg_too_long`）；chat.postMessage 建议 ≤ 4000、超过 40000 截断
 *   （https://docs.slack.dev/reference/methods/chat.update 、https://docs.slack.dev/reference/methods/chat.postMessage ）。
 *   所以每条消息的文本取 4000 为上限，超长按 {@link splitMrkdwn} 拆成多条。
 * - section 块的 `text` ≤ 3000、`fields` 每项 ≤ 2000、`block_id` ≤ 255
 *   （https://docs.slack.dev/reference/block-kit/blocks/section-block ）。
 * - 按钮文字 ≤ 75、`action_id` ≤ 255、`value` ≤ 2000、`url` ≤ 3000；链接按钮被点也会收到交互负载、要确认
 *   （https://docs.slack.dev/reference/block-kit/block-elements/button-element ）。
 * - 勾选框最多 10 项（https://docs.slack.dev/reference/block-kit/block-elements/checkboxes-element ）。
 */

export type Block = Record<string, unknown>;
export interface SlackPost {
  text: string;
  blocks?: Block[];
  /** The same content as text only, sent instead when Slack rejects `blocks` (a table block). */
  fallback?: SlackPost[];
}

/** 一条消息 `text` 的上限。 */
export const TEXT_LIMIT = 4000;
/** section 块文本的上限。 */
export const SECTION_TEXT_LIMIT = 3000;
const FIELD_LIMIT = 2000;
const PLAIN_LIMIT = 75;

type Locale = "zh" | "en";

const T = {
  en: {
    sep: ": ",
    approval: "Approval",
    question: "Question",
    tool: "Tool",
    agent: "Agent",
    summary: "Summary",
    status: "Status",
    reason: "Reason",
    expires: "Expires",
    answer: "Answer",
    approve: {
      once: "Approve once",
      session: "Approve for this session",
      always: "Always approve",
    },
    deny: "Deny",
    openWeb: "Open on web",
    answerOnWeb: "Answer on the web",
    submit: "Submit",
    details: "Details",
    connect: "Connect",
    connectText: (app: string) => `*${app}* needs to be connected.`,
    bind: "Link account",
    review: "Review request",
    input: "Fill in details",
    open: "Open on web",
    morePending: (n: number) => `and ${n} more waiting on the web`,
    approvalStates: {
      pending: "Pending",
      approved: "Approved",
      denied: "Denied",
      expired: "Expired",
      cancelled: "Cancelled",
      skipped: "Skipped (replied instead)",
    },
    questionStates: {
      pending: "Pending",
      answered: "Answered",
      skipped: "Skipped (replied instead)",
      expired: "Expired",
      cancelled: "Cancelled",
      woken: "Wait ended",
    },
  },
  zh: {
    sep: "：",
    approval: "审批",
    question: "提问",
    tool: "工具",
    agent: "Agent",
    summary: "摘要",
    status: "状态",
    reason: "原因",
    expires: "过期时间",
    answer: "回答",
    approve: { once: "批准一次", session: "本会话内批准", always: "始终批准" },
    deny: "拒绝",
    openWeb: "在网页上打开",
    answerOnWeb: "到网页上回答",
    submit: "提交",
    details: "详情",
    connect: "连接",
    connectText: (app: string) => `需要连接 *${app}*。`,
    bind: "绑定账号",
    review: "审阅请求",
    input: "填写信息",
    open: "在网页打开",
    morePending: (n: number) => `另有 ${n} 项待处理，请到网页查看`,
    approvalStates: {
      pending: "待审批",
      approved: "已批准",
      denied: "已拒绝",
      expired: "已过期",
      cancelled: "已取消",
      skipped: "已跳过（已直接回复）",
    },
    questionStates: {
      pending: "待回答",
      answered: "已回答",
      skipped: "已跳过（已直接回复）",
      expired: "已过期",
      cancelled: "已取消",
      woken: "等待已结束",
    },
  },
} as const;

const SCOPE_ORDER = { once: 0, session: 1, always: 2 } as const;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 截到 `n` 个码元以内（末尾加省略号）：不拆代理对，也不把 `esc()` 产生的实体（`&amp;` / `&lt;` / `&gt;`）
 * 切成半截——切点落在实体中间时退到该实体之前。mrkdwn 文本里的 `&` 都已转义成实体，故末尾 4 个码元内
 * 没有 `;` 收尾的 `&` 一定是被切断的实体。
 */
function trunc(s: string, n: number): string {
  if (s.length <= n) return s;
  let at = n - 1;
  const c = s.charCodeAt(at - 1);
  if (c >= 0xd800 && c <= 0xdbff) at--;
  let head = s.slice(0, at);
  const amp = head.lastIndexOf("&");
  if (amp >= 0 && amp >= head.length - 4 && !head.slice(amp).includes(";")) {
    head = head.slice(0, amp);
  }
  return `${head}…`;
}

const plain = (text: string) => ({
  type: "plain_text",
  text: trunc(text, PLAIN_LIMIT),
  emoji: true,
});
const md = (text: string, limit = SECTION_TEXT_LIMIT) => ({
  type: "mrkdwn",
  text: trunc(text, limit),
});
const section = (text: string): Block => ({ type: "section", text: md(text) });
const context = (text: string): Block => ({ type: "context", elements: [md(text)] });
const actions = (elements: Block[], blockId?: string): Block => ({
  type: "actions",
  ...(blockId !== undefined && { block_id: blockId }),
  elements,
});
/** 与 SDK 内部的 isHttpUrl 相同的判断（SDK 未导出）：http(s) 绝对地址，长度不超过按钮 url 的上限 3000。 */
function isHttpUrl(v: string, max = 3000): boolean {
  if (v.length > max) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** 占位：不是 http(s) 的链接不做成按钮，由 {@link placeLinkText} 换成纯文本。 */
const LINK_TEXT = "_capy_link_text";

const link = (actionId: string, label: string, url: string): Block =>
  isHttpUrl(url)
    ? { type: "button", action_id: actionId, text: plain(label), url }
    : { type: LINK_TEXT, text: `${label}: ${esc(url)}` };

/** 把 actions 块里的链接占位挪到紧随其后的 context 块里（纯文本）；actions 块空了就去掉。 */
function placeLinkText(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const els = b.type === "actions" ? (b.elements as Block[]) : undefined;
    if (!els?.some((e) => e.type === LINK_TEXT)) {
      out.push(b);
      continue;
    }
    const rest = els.filter((e) => e.type !== LINK_TEXT);
    if (rest.length > 0) out.push({ ...b, elements: rest });
    const texts = els.filter((e) => e.type === LINK_TEXT).map((e) => String(e.text));
    out.push(context(texts.join("\n")));
  }
  return out;
}
const button = (
  actionId: string,
  label: string,
  value: string,
  style?: "primary" | "danger",
): Block => ({
  type: "button",
  action_id: actionId,
  text: plain(label),
  value,
  ...(style !== undefined && { style }),
});

const textOf = (t: string | { zh: string; en: string }, locale: Locale) =>
  typeof t === "string" ? t : t[locale];

/** Slack 日期格式化（客户端按查看者时区显示，退回文本为原 ISO 时间）。 */
function slackDate(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return esc(iso);
  return `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} {time}|${esc(iso)}>`;
}

function approvalBlocks(c: Extract<ChannelCard, { kind: "approval" }>, locale: Locale): Block[] {
  const t = T[locale];
  const tool = c.appName ? `${c.appName} / ${c.toolName}` : c.toolName;
  const blocks: Block[] = [
    section(`*${t.approval}${t.sep}${esc(c.title)}*`),
    {
      type: "section",
      fields: [
        md(`*${t.tool}*\n${esc(tool)}`, FIELD_LIMIT),
        md(`*${t.agent}*\n${esc(c.agentName)}`, FIELD_LIMIT),
      ],
    },
  ];
  // inputPreview is the kernel's one-line summary of the call (never the raw input). A plain_text
  // section shows it verbatim: no mrkdwn, links, mentions or <!channel> are parsed in it.
  if (c.inputPreview !== "") {
    blocks.push({
      type: "section",
      text: {
        type: "plain_text",
        text: trunc(`${t.summary}${t.sep}${c.inputPreview}`, SECTION_TEXT_LIMIT),
        emoji: false,
      },
    });
  }
  if (c.state !== "pending") {
    const state = t.approvalStates[c.state];
    const by = c.decidedBy ? ` (${esc(c.decidedBy)})` : "";
    blocks.push(context(`${t.status}${t.sep}${state}${by}`));
    if (c.state === "denied" && c.denyReason)
      blocks.push(context(`${t.reason}${t.sep}${esc(c.denyReason)}`));
    blocks.push(actions([link("cap_link_web", t.details, c.webUrl)]));
    return blocks;
  }
  blocks.push(context(`${t.expires}${t.sep}${slackDate(c.expiresAt)}`));
  const web = link("cap_link_web", t.openWeb, c.webUrl);
  try {
    const scopes = [...c.scopes].sort((a, b) => SCOPE_ORDER[a] - SCOPE_ORDER[b]);
    const els = scopes.map((scope, i) =>
      button(
        `cap_a_${scope}`,
        t.approve[scope],
        encodeActionValue({ k: "a", id: c.id, action: "approve", scope }),
        i === 0 ? "primary" : undefined,
      ),
    );
    els.push(
      button(
        "cap_a_deny",
        t.deny,
        encodeActionValue({ k: "a", id: c.id, action: "deny" }),
        "danger",
      ),
    );
    blocks.push(actions([...els, web]));
  } catch {
    // 按钮值超长（卡片 id 异常）：只给网页链接
    blocks.push(actions([web]));
  }
  return blocks;
}

function questionInputs(c: Extract<ChannelCard, { kind: "question" }>, locale: Locale): Block[] {
  const t = T[locale];
  const web = link("cap_link_web", t.answerOnWeb, c.webUrl);
  const f = c.form.fields[0];
  // With textReply the Other path is a plain reply, so a field with allowOther still gets its
  // controls, never an Other button.
  // choices (core#867): one button per choice, first primary; a click answers at once
  const choices = questionChoiceButtons(c.form, locale);
  if (choices) {
    try {
      const els = choices.buttons.map((b, i) =>
        button(
          `cap_q_${i}`,
          b.label,
          encodeActionValue({ k: "q", id: c.id, key: choices.key, value: b.value }),
          b.primary ? "primary" : undefined,
        ),
      );
      return [actions([...els, web])];
    } catch {
      return [actions([web])];
    }
  }
  const inline = questionRenderableInline(c.form, { textReply: c.textReply !== undefined });
  if (!inline || !f || !("enum" in f.schema)) return [actions([web])];
  const options = f.schema.enum;
  try {
    if (!f.multiSelect) {
      const els = options.map((o, i) =>
        button(`cap_q_${i}`, o, encodeActionValue({ k: "q", id: c.id, key: f.key, value: o })),
      );
      return [actions([...els, web])];
    }
    const blockId = multiBlockId(c.id);
    if (blockId.length > 255) return [actions([web])];
    const submit = button(
      MULTI_SUBMIT_ACTION,
      t.submit,
      encodeActionValue({ k: "m", id: c.id, key: f.key, options }),
      "primary",
    );
    return [
      actions(
        [
          {
            type: "checkboxes",
            action_id: MULTI_SELECT_ACTION,
            options: options.map((o, i) => ({ text: plain(o), value: String(i) })),
          },
        ],
        blockId,
      ),
      actions([submit, web]),
    ];
  } catch {
    // 选项太长、装不进按钮值：只给网页链接
    return [actions([web])];
  }
}

/** The state's label; a state this plugin does not know (a newer kernel) uses the SDK's label. */
function questionState(state: string, locale: Locale): string {
  const states: Record<string, string> = T[locale].questionStates;
  return states[state] ?? esc(questionStateLabel(state, locale));
}

function questionBlocks(c: Extract<ChannelCard, { kind: "question" }>, locale: Locale): Block[] {
  const t = T[locale];
  const title = textOf(c.form.title, locale);
  const f = c.form.fields[0];
  const lines = [`*${t.question}${t.sep}${esc(title)}*`];
  if (f && c.form.fields.length === 1) {
    const label = textOf(f.label, locale);
    if (label !== title) lines.push(esc(label));
    if (f.description !== undefined) lines.push(`_${esc(textOf(f.description, locale))}_`);
  }
  const body = questionBody(c.form, locale);
  if (body !== undefined) lines.push(esc(body));
  const blocks: Block[] = [section(lines.join("\n"))];
  if (c.state === "pending") {
    blocks.push(...questionInputs(c, locale));
    if (c.textReply !== undefined)
      blocks.push(context(esc(questionTextReplyHint(c.textReply, locale))));
    return blocks;
  }
  const status = `${t.status}${t.sep}${questionState(c.state, locale)}`;
  const answer = c.answerSummary ? `\n${t.answer}${t.sep}${esc(c.answerSummary)}` : "";
  blocks.push(context(`${status}${answer}`));
  blocks.push(actions([link("cap_link_web", t.details, c.webUrl)]));
  return blocks;
}

const STEP_LIMIT = 300;
/** Pending actions drawn as buttons; the rest are counted in one line (the web lists them all). */
export const PENDING_BUTTONS = 20;

/**
 * The run's progress card, edited in place: the title (+ meta), the status line and the pinned
 * text as mrkdwn (model and extension Markdown, like an answer), the latest steps as a
 * preformatted rich text block (plain text elements: model-written arguments never become links,
 * mentions or formatting), then the pending actions and the web link as link buttons. A finished
 * card carries fewer fields; only the ones present are drawn. Slack blocks have no head colour.
 */
function progressBlocks(c: Extract<ChannelCard, { kind: "progress" }>, locale: Locale): Block[] {
  const blocks: Block[] = [
    section(c.meta ? `*${esc(c.title)}*  ·  ${esc(c.meta)}` : `*${esc(c.title)}*`),
  ];
  if (c.status) blocks.push(section(markdownToMrkdwn(c.status)));
  if (c.pinned) blocks.push(section(markdownToMrkdwn(c.pinned)));
  // Slack rejects an empty text element: a step that is only whitespace draws nothing
  const steps = c.steps.map((x) => x.replace(/\s+/g, " ").trim()).filter((x) => x !== "");
  if (steps.length > 0) {
    const text = steps.map((x) => plainTrunc(x, STEP_LIMIT)).join("\n");
    blocks.push({
      type: "rich_text",
      elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text }] }],
    });
  }
  // an actions block holds at most 25 elements: the rest of the pending actions are counted
  const shown = c.pending.slice(0, PENDING_BUTTONS);
  blocks.push(
    actions([
      ...shown.map((p, i) => link(`cap_link_pending_${i}`, p.text, p.url)),
      link("cap_link_web", c.urlText, c.url),
    ]),
  );
  const more = c.pending.length - shown.length;
  if (more > 0) blocks.push(context((T[locale] ?? T.en).morePending(more)));
  return blocks;
}

/** Cut raw text (no entities) to `n` code units with an ellipsis, never splitting a surrogate pair. */
function plainTrunc(s: string, n: number): string {
  if (s.length <= n) return s;
  let at = n - 1;
  const c = s.charCodeAt(at - 1);
  if (c >= 0xd800 && c <= 0xdbff) at--;
  return `${s.slice(0, at)}…`;
}

/** A card kind this plugin does not know (a newer kernel): the SDK's text form, never a throw. */
function unknownBlocks(card: never, locale: Locale): Block[] {
  let text: unknown;
  try {
    text = renderCardAsText(card, locale);
  } catch {
    text = undefined;
  }
  return [section(typeof text === "string" && text !== "" ? markdownToMrkdwn(text) : "…")];
}

/** 一张卡片 → Block Kit blocks（按钮文字与固定词按 locale）。 */
export function renderCard(card: ChannelCard, locale: Locale): Block[] {
  return placeLinkText(cardBlocks(card, locale));
}

function cardBlocks(card: ChannelCard, locale: Locale): Block[] {
  const t = T[locale] ?? T.en;
  switch (card.kind) {
    case "approval":
      return approvalBlocks(card, locale);
    case "question":
      return questionBlocks(card, locale);
    case "connect":
      return [
        section(t.connectText(esc(card.appName))),
        actions([link("cap_link_connect", t.connect, card.url)]),
      ];
    case "bind":
      return [
        section(esc(card.text)),
        actions([
          link(
            "cap_link_bind",
            t[linkLabelKey("purpose" in card ? card.purpose : undefined)],
            card.url,
          ),
        ]),
      ];
    case "progress":
      return progressBlocks(card, locale);
    default:
      return unknownBlocks(card, locale);
  }
}

/** 卡片自身已显示的标题（随附文本与它相同时不再单独显示一遍）。 */
function cardHeadline(card: ChannelCard, locale: Locale): string | undefined {
  switch (card.kind) {
    case "approval":
      return card.title;
    case "question":
      return textOf(card.form.title, locale);
    case "bind":
      return card.text;
    case "progress":
      return card.title;
    default:
      return undefined;
  }
}

/**
 * An outbound message → the Slack messages to send, in order. The text becomes mrkdwn, split at
 * 4000 without cards and at 3000 with cards (the last part goes into a section block); the cards go
 * on the last message (its id is the one returned, and later card updates edit it). In a message
 * with blocks, `text` is the notification and accessibility fallback.
 *
 * Markdown tables become native table blocks (table-block.ts): one table per message, as its last
 * block, after a section with the text before it (that text split at 3000 when longer, the earlier
 * parts sent as messages of their own). A table too large for one block is sent as several
 * messages, each with the header row. Such a message carries `fallback`: the same content as
 * text only (the table as a list), sent instead when Slack rejects the blocks. A table that can't be
 * a native table (over 20 columns) is a list in the text.
 */
export function renderSend(message: OutboundMessage, locale: Locale): SlackPost[] {
  const posts: SlackPost[] = [];
  let pending: string[] = [];
  for (const seg of segmentTables(message.text)) {
    const tables = seg.kind === "table" ? tableBlocks(seg.table) : undefined;
    if (seg.kind === "text" || !tables) {
      pending.push(...(seg.kind === "text" ? seg.lines : tableToListMarkdown(seg.table)));
      continue;
    }
    const list = markdownToMrkdwn(tableToListMarkdown(seg.table).join("\n"));
    tables.forEach((table, i) => {
      const lead = i === 0 ? markdownToMrkdwn(trimBlank(pending).join("\n")) : "";
      const chunks = lead.trim() === "" ? [] : splitMrkdwn(lead, SECTION_TEXT_LIMIT);
      const last = chunks.pop();
      posts.push(...chunks.map((text) => ({ text })));
      const full = [last, list].filter((t) => t !== undefined && t.trim() !== "").join("\n\n");
      posts.push({
        text: trunc(full, TEXT_LIMIT),
        blocks: [...(last !== undefined ? [section(last)] : []), table],
        fallback: splitMrkdwn(full, TEXT_LIMIT).map((text) => ({ text })),
      });
    });
    pending = [];
  }
  const rest = (posts.length > 0 ? trimBlank(pending) : pending).join("\n");
  const trailing = posts.length > 0 ? rest : message.text;
  return [...posts, ...renderText(rest, trailing, message.cards ?? [], locale, posts.length > 0)];
}

/** The lines without blank lines at the start and the end. */
function trimBlank(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] ?? "").trim() === "") a++;
  while (b > a && (lines[b - 1] ?? "").trim() === "") b--;
  return lines.slice(a, b);
}

/** The text after the last table (or the whole text) and the cards, as {@link renderSend} sends them. */
function renderText(
  md: string,
  headlineText: string,
  cards: ChannelCard[],
  locale: Locale,
  afterTable: boolean,
): SlackPost[] {
  const mrkdwn = markdownToMrkdwn(md);
  if (cards.length === 0) {
    if (mrkdwn.trim() === "") return afterTable ? [] : [{ text: "…" }];
    return splitMrkdwn(mrkdwn, TEXT_LIMIT).map((text) => ({ text }));
  }
  const chunks = mrkdwn.trim() === "" ? [] : splitMrkdwn(mrkdwn, SECTION_TEXT_LIMIT);
  const last = chunks.pop();
  const posts: SlackPost[] = chunks.map((text) => ({ text }));
  const dup = cards.some((c) => cardHeadline(c, locale)?.trim() === headlineText.trim());
  const blocks: Block[] = last !== undefined && !dup ? [section(last)] : [];
  cards.forEach((c, i) => {
    if (i > 0) blocks.push({ type: "divider" });
    blocks.push(...renderCard(c, locale));
  });
  const fallback = last ?? esc(cards.map((c) => cardText(c, locale)).join("\n\n"));
  posts.push({ text: trunc(fallback, TEXT_LIMIT), blocks });
  return posts;
}

/** The notification text of a card: the progress card's title, otherwise the SDK's text form. */
function cardText(card: ChannelCard, locale: Locale): string {
  if (card.kind === "progress") return card.meta ? `${card.title} · ${card.meta}` : card.title;
  try {
    const text: unknown = renderCardAsText(card, locale);
    return typeof text === "string" ? text : "…";
  } catch {
    return "…";
  }
}

/**
 * 编辑用：必须装进一条消息，否则抛不可重试的 `too_large`（内核改为把完整文本作为新消息发送，由 send 拆分）。
 */
export function renderUpdate(message: OutboundMessage, locale: Locale): SlackPost {
  const posts = renderSend(message, locale);
  const only = posts[0];
  if (posts.length !== 1 || !only) {
    throw new ChannelSendError("message too long for a single Slack message", {
      retryable: false,
      reason: "too_large",
    });
  }
  return only;
}

function linkLabelKey(purpose: unknown) {
  return purpose === "review" || purpose === "input" || purpose === "open" ? purpose : "bind";
}
