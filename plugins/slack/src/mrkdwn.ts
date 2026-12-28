/**
 * Markdown → Slack mrkdwn（https://docs.slack.dev/messaging/formatting-message-text ，2026-10-20 查阅）：
 * 粗体 `*x*`、斜体 `_x_`、删除线 `~x~`、行内代码与代码块（不支持语言标注）、链接 `<url|text>`、引用 `>`；
 * 没有标题与列表语法——标题转为粗体行，无序列表转为「•」，有序列表原样保留。
 * No table syntax either: tables become lists (tables.ts).
 * 文本里的 `&`、`<`、`>` 必须转义为 `&amp;`、`&lt;`、`&gt;`（Slack 用它们做控制序列）。
 */

import { tablesToLists } from "./tables.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 链接地址里的 `<`、`>`、`|` 会截断 / 篡改 `<url|text>` 语法（模型文本可借此注入 `<!channel>` 等控制序列），
 * 一律百分号编码；`&` 转义为 `&amp;`。
 */
const safeUrl = (url: string) =>
  url.replace(/&/g, "&amp;").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C");

const BOLD = "\u0001";
const HOLD = "\u0000";

/** 非代码片段的行内格式。 */
function formatSpan(seg: string): string {
  const held: string[] = [];
  const hold = (v: string) => {
    held.push(v);
    return `${HOLD}${held.length - 1}${HOLD}`;
  };
  let s = seg
    .replace(
      /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g,
      (_m, label: string, url: string) =>
        hold(`<${safeUrl(url)}|${esc(label.replace(/\|/g, "¦"))}>`),
    )
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, (_m, url: string) => hold(`<${safeUrl(url)}>`));
  s = esc(s)
    .replace(/\*\*\*(?=\S)(.*?\S)\*\*\*/g, `${BOLD}_$1_${BOLD}`)
    .replace(/\*\*(?=\S)(.*?\S)\*\*/g, `${BOLD}$1${BOLD}`)
    .replace(/(?<!\w)__(?=\S)(.*?\S)__(?!\w)/g, `${BOLD}$1${BOLD}`)
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, "_$1_")
    .replace(/(?<![\w*])\*([^\s*])\*(?![\w*])/g, "_$1_")
    .replace(/~~(?=\S)(.*?\S)~~/g, "~$1~")
    .replaceAll(BOLD, "*");
  return s.replace(
    new RegExp(`${HOLD}(\\d+)${HOLD}`, "g"),
    (_m, i: string) => held[Number(i)] ?? "",
  );
}

/** 一行（非代码块）的行内转换：行内代码原样（只转义），其余做格式转换。 */
function inline(line: string): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(/`[^`\n]+`/g)) {
    out += formatSpan(line.slice(last, m.index)) + esc(m[0]);
    last = m.index + m[0].length;
  }
  return out + formatSpan(line.slice(last));
}

function convertLine(line: string): string {
  const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  if (h) {
    const body = (h[1] ?? "").replace(/\*\*|__/g, "");
    return body === "" ? "" : `*${inline(body)}*`;
  }
  const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (li) return `${li[1]}• ${inline(li[2] ?? "")}`;
  const q = /^(\s*)>\s?(.*)$/.exec(line);
  if (q) return `${q[1]}> ${inline(q[2] ?? "")}`;
  return inline(line);
}

/**
 * Converts a model reply from Markdown to Slack mrkdwn. mrkdwn has no tables: each table becomes a
 * list first (see tables.ts); {@link renderSend} sends native table blocks where it can.
 */
export function markdownToMrkdwn(md: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of tablesToLists(md).split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      out.push("```");
      inFence = !inFence;
      continue;
    }
    out.push(inFence ? esc(line) : convertLine(line));
  }
  if (inFence) out.push("```");
  return out.join("\n");
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** 在 `max` 以内切下一段：优先在空格处（去掉该空格），否则硬切（不拆代理对）。 */
function cut(s: string, max: number): [string, string] {
  const sp = s.lastIndexOf(" ", max);
  if (sp > max / 2) return [s.slice(0, sp), s.slice(sp + 1)];
  let at = max;
  if (isHigh(s.charCodeAt(at - 1))) at--;
  return [s.slice(0, at), s.slice(at)];
}

interface MrkdwnChunkState {
  out: string[];
  cur: string[];
  len: number;
  open: boolean;
  limit: number;
}

function pushChunkLine(state: MrkdwnChunkState, line: string): void {
  state.len += (state.cur.length > 0 ? 1 : 0) + line.length;
  state.cur.push(line);
}

function flushChunk(state: MrkdwnChunkState, final = false): void {
  const lines = [...state.cur];
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  let s = lines.join("\n");
  if (state.open && !final) s += "\n```";
  if (s.trim() !== "" && s !== "```\n```") state.out.push(s);
  state.cur = [];
  state.len = 0;
  if (state.open && !final) pushChunkLine(state, "```");
}

function remainingRoom(state: MrkdwnChunkState, reserve: number): number {
  return state.limit - reserve - (state.cur.length > 0 ? state.len + 1 : 0);
}

function appendWrappedLine(state: MrkdwnChunkState, line: string, reserve: number): void {
  let rest = line;
  while (rest.length > 0) {
    if (remainingRoom(state, reserve) < Math.min(rest.length, 8)) flushChunk(state);
    const r = remainingRoom(state, reserve);
    if (rest.length <= r) {
      pushChunkLine(state, rest);
      break;
    }
    const [piece, remainder] = cut(rest, r);
    pushChunkLine(state, piece);
    rest = remainder;
    flushChunk(state);
  }
}

/**
 * Splits mrkdwn text into chunks of at most `limit` UTF-16 code units, trimming leading/trailing
 * blank lines per chunk, breaking long lines at spaces when possible, and balancing code fences.
 */
export function splitMrkdwn(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const state: MrkdwnChunkState = { out: [], cur: [], len: 0, open: false, limit };
  for (const line of text.split("\n")) {
    const isFence = /^\s*```/.test(line);
    const openAfterLine = isFence ? !state.open : state.open;
    const reserve = openAfterLine ? 4 : 0;
    if (line.length <= remainingRoom(state, reserve)) {
      pushChunkLine(state, line);
    } else if (state.cur.length > 0 && line.length <= limit - reserve - (state.open ? 4 : 0)) {
      flushChunk(state);
      pushChunkLine(state, line);
    } else {
      appendWrappedLine(state, line, reserve);
    }
    if (isFence) state.open = !state.open;
  }
  flushChunk(state, true);
  return state.out;
}
