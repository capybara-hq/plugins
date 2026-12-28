/**
 * Markdown → Lark 卡片 JSON 2.0 富文本（`markdown` 组件）。
 *
 * 依据（2026-10-20 查阅）：https://open.larksuite.com/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-components/content-components/rich-text
 * - JSON 2.0 的富文本支持除 HTMLBlock 外的全部 CommonMark 语法（标题、强调、列表、引用、代码块、表格、链接），
 *   所以模型回复的 Markdown 基本原样保留；
 * - 另外解析一组 HTML 风格的标签：`<at>`（**@ 人，`<at id=all></at>` 是 @所有人**）、`<person>`、`<font>`、
 *   `<a>`、`<link>`、`<text_tag>`、`<raw>`、`<local_datetime>`、`<number_tag>`、`<br>`、`<hr>`；
 * - 特殊字符用 HTML 实体 `&#编号;` 转义；超链接只支持 http / https。
 *
 * 防注入（与 Slack 的 `<!channel>` 同等关键）：模型文本不能借这些标签 @ 所有人 / 任何人或改写卡片。
 * - 代码之外：`&` → `&#38;`、`<` → `&#60;`、`\` → `&#92;`（反斜杠不能用来抵消下文给方括号加的转义）。于是任何 `<tag` 都不成立；模型写的实体（`&#60;at …`）也只会原样显示。
 *   An escaped pipe `\|` becomes `&#124;`: a literal `|` that does not split a table cell.
 * - Tables (GFM pipe syntax) render natively: per the page above, at most four tables per rich text
 *   component and five body rows per page (more rows are paginated). {@link splitMarkdown} keeps a
 *   table in one card when it fits, repeats the header row when it must split one, and starts a new
 *   card before a fifth table.
 * - 链接（与 Slack 的 mrkdwn.ts 一致）：只有地址为 `http(s)://` 或 `mailto:` 的 `[文字](地址)` 与 `<地址>` 自动链接
 *   做成链接——地址里会破坏语法的字符（空格、括号、方括号、`<` `>` `"` `\`）百分号编码，地址里不做实体转义；
 *   其余写法（`javascript:`、`lark://`、`data:` 等地址、图片 `![…](…)`、引用式链接 `[x][1]` / `[1]: …`）一律把
 *   `[` `]` 加反斜杠，作为普通文字显示。
 * - 代码之内（行内代码、顶格的 ``` / ~~~ 代码块；列表 / 引用里的围栏当普通文本、照常转义）：见 `neutralizeCode`
 *   （Ruling A39，误判为代码的文本也拼不出标签 / 链接）；CommonMark 不解析其中的标签，为了代码可原样复制不做实体转义；
 *   但不确定 Lark 的渲染器是否在代码里也认 `<at>`（或先解码实体），所以把 `<at`、`&#60;at`、`&lt;at`、`&#x3c;at`
 *   在 `at` 前插入 U+200B（零宽空格）拆开，其余字符不动。
 * 纯文本里的 `@all` 不会 @ 人（卡片只认 `<at>` 标签），原样保留。
 */

/** 零宽空格（U+200B）。 */
const ZWSP = "\u200b";

/**
 * 把 `<at` / `</at`（含实体写法 `&#60;at`、`&lt;at`、`&#x3c;at`，大小写不敏感）拆开，使其不再是标签。用于代码内容，
 * 以及纯文本字段（卡片标题、按钮文字、摘要：本不解析标签，仍兜底处理）。
 */
export const neutralizeAt = (s: string) =>
  s.replace(/(<|&(?:#0*60|#x0*3c|lt);?)(\s*\/?\s*)(at)(?=[\s>/&]|$)/gi, `$1${ZWSP}$2$3`);

/**
 * 代码区（围栏代码块、行内代码）的中和（Ruling A39）：除 {@link neutralizeAt} 外，在 `<` 与其后的字母或 `/` 之间、
 * `]` 与 `(` 之间、`://` 的 `:` 之后插入 U+200B。真正的代码只是多了看不见的字符；被误判为代码的文本也拼不出
 * 标签、Markdown 链接或自动链接——分类错了只影响外观，不会漏过转义。
 */
export const neutralizeCode = (s: string) =>
  neutralizeAt(s)
    .replace(/<(?=[A-Za-z/])/g, `<${ZWSP}`)
    .replace(/\](?=\()/g, `]${ZWSP}`)
    .replace(/:(?=\/\/)/g, `:${ZWSP}`);

const LINK_SCHEME = /^(?:https?:\/\/|mailto:)/i;

/** 文本字符的转义（代码之外、链接之外）。 */
function escChar(c: string): string {
  switch (c) {
    case "&":
      return "&#38;";
    case "<":
      return "&#60;";
    case "[":
      return "\\[";
    case "]":
      return "\\]";
    case "\\":
      return "&#92;";
    default:
      return c;
  }
}
const escText = (s: string) => s.replace(/[&<[\]\\]/g, escChar);

/** 链接地址：会破坏 `[文字](地址)` 语法的字符百分号编码；`&` 原样（地址里不做实体转义）。 */
const encodeDest = (url: string) =>
  url.replace(
    /[\s()<>[\]"\\`]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );

/**
 * 从 `s[open]`（`(`）之后读一个内联链接地址：到空白或不配对的 `)` 为止（地址里的括号要配对，如维基百科链接）。
 * 返回地址与收尾 `)` 之后的位置；不是合法的 `(地址)` 返回 undefined。
 */
function readDest(s: string, open: number): { dest: string; end: number } | undefined {
  let depth = 0;
  for (let i = open + 1; i < s.length; i++) {
    const c = s[i] as string;
    if (/\s/.test(c)) return undefined;
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return i > open + 1 ? { dest: s.slice(open + 1, i), end: i + 1 } : undefined;
      depth--;
    }
  }
  return undefined;
}

function tryParseInlineLink(
  s: string,
  i: number,
): { rendered: string; nextIndex: number } | undefined {
  if (s[i - 1] === "!") return undefined;
  const close = s.indexOf("]", i + 1);
  if (close <= i || s[close + 1] !== "(") return undefined;
  const label = s.slice(i + 1, close);
  if (/[[\]\n]/.test(label)) return undefined;
  const d = readDest(s, close + 1);
  if (!d || !LINK_SCHEME.test(d.dest)) return undefined;
  return { rendered: `[${escText(label)}](${encodeDest(d.dest)})`, nextIndex: d.end };
}

/** Escapes text outside code blocks while preserving allowed links. */
function escapeText(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === "<") {
      const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i));
      if (m) {
        const url = m[1] as string;
        out += `[${escText(url)}](${encodeDest(url)})`;
        i += m[0].length;
        continue;
      }
    }
    if (c === "[") {
      const link = tryParseInlineLink(s, i);
      if (link) {
        out += link.rendered;
        i = link.nextIndex;
        continue;
      }
    }
    if (c === "\\" && s[i + 1] === "|") {
      // `\|` is a literal pipe (in a table cell, not a delimiter); the entity keeps it one
      out += "&#124;";
      i += 2;
      continue;
    }
    out += escChar(c);
    i++;
  }
  // Break non-http(s) `scheme://` sequences (such as `lark://` or `javascript://`) so the renderer does not auto-link them.
  return out.replace(/([A-Za-z][A-Za-z0-9+.-]*):(?=\/\/)/g, (m, scheme: string) =>
    /^https?$/i.test(scheme) ? m : `${m}${ZWSP}`,
  );
}

/**
 * 一行（不在代码块里）：行内代码按 CommonMark 认——开头的反引号串与其后第一个**等长**的反引号串配对，
 * 配不上的反引号串是普通文字。行内代码只做 {@link neutralizeCode}，其余转义。
 */
function convertLine(line: string): string {
  const runAt = (j: number) => {
    let n = 0;
    while (line[j + n] === "`") n++;
    return n;
  };
  let out = "";
  let last = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    const n = runAt(i);
    let close = -1;
    for (let j = i + n; j < line.length; ) {
      const m = line[j] === "`" ? runAt(j) : 0;
      if (m === 0) {
        j++;
        continue;
      }
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close < 0) {
      i += n;
      continue;
    }
    out += escapeText(line.slice(last, i)) + neutralizeCode(line.slice(i, close + n));
    i = last = close + n;
  }
  return out + escapeText(line.slice(last));
}

/** 一个已打开的代码块围栏：字符（反引号或波浪号）、长度、开头行的 info 字符串。 */
export interface Fence {
  char: "`" | "~";
  len: number;
  info: string;
}

/**
 * 一行是否打开代码块围栏（保守判定，宁可多转义）：只认**顶格**（没有缩进、不在引用 `>` 里）的 3 个以上同种字符；
 * 反引号围栏的 info 字符串不能含反引号（"```a```" 是行内代码，不是围栏）。列表项、引用里的围栏按 CommonMark
 * 的容器块规则可能随容器提前结束，这里不追踪容器，一律当普通文本：其后各行照常转义，最坏只是嵌套代码块里
 * 显示出实体（外观问题），不会让标签漏过转义。
 */
export function fenceOpener(line: string): Fence | undefined {
  const m = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return undefined;
  const run = m[1] as string;
  const info = m[2] as string;
  if (run[0] === "`" && info.includes("`")) return undefined;
  return { char: run[0] as "`" | "~", len: run.length, info: info.trim() };
}

/**
 * 一行是否收尾 `fence`：同种字符、不短于开头，后面只有空白。收尾从宽：前面有任意空白缩进也算（多收尾只会让
 * 之后的行多转义，安全）。
 */
export function fenceCloses(line: string, fence: Fence): boolean {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  return m !== null && (m[1] as string)[0] === fence.char && (m[1] as string).length >= fence.len;
}

/** 把模型回复的 Markdown 转为卡片富文本内容（见文件注释）。 */
export function toCardMarkdown(md: string): string {
  const out: string[] = [];
  let fence: Fence | undefined;
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (fence !== undefined) {
      if (fenceCloses(line, fence)) fence = undefined;
      out.push(neutralizeCode(line));
      continue;
    }
    fence = fenceOpener(line);
    out.push(fence !== undefined ? neutralizeCode(line) : convertLine(line));
  }
  return spaceTables(out).join("\n");
}

/**
 * A blank line before and after every table: a table right under a paragraph line may not start
 * a table in every renderer, and in GFM a text line right after a table is one more row.
 */
function spaceTables(lines: string[]): string[] {
  const tables = findTables(lines);
  if (tables.size === 0) return lines;
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (tables.has(i) && i > 0 && (lines[i - 1] ?? "").trim() !== "") out.push("");
    out.push(line);
    const next = lines[i + 1];
    if ([...tables.values()].includes(i + 1) && next !== undefined && next.trim() !== "") {
      out.push("");
    }
  });
  return out;
}

/**
 * 把一个值（agent 名、工具名、决定人等）按纯文本显示：行内 Markdown 标点加反斜杠，行首的 `#` / `-` / `+`
 * （标题、列表）加反斜杠，`&` / `<` 转实体。先加反斜杠再转实体，实体里的 `#` 不会被转义。
 */
export function escapePlain(s: string): string {
  return s
    .replace(/[\\`*_~[\]()!|>]/g, (c) => `\\${c}`)
    .replace(/^(\s*)([#+-])/gm, "$1\\$2")
    .replace(/&/g, "&#38;")
    .replace(/</g, "&#60;");
}

/** 代码块内容：拆 `<at`，并打断连续的反引号（不让内容提前收尾代码块）。 */
export function codeSafe(s: string): string {
  return neutralizeCode(s).replace(/`(?=`)/g, `\`${ZWSP}`);
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** 硬切点 `at` 落在实体（`&#38;` 之类）或代理对中间时往前退。 */
function safeCut(s: string, at: number): number {
  let i = at;
  if (i > 0 && isHigh(s.charCodeAt(i - 1))) i--;
  const amp = s.lastIndexOf("&", i - 1);
  if (amp >= 0 && i - amp <= 8) {
    const semi = s.indexOf(";", amp);
    if (semi >= i && /^&#?\w+;$/.test(s.slice(amp, semi + 1))) i = amp;
  }
  return i > 0 ? i : at;
}

/**
 * 在 `max` 以内切下一段：优先在空格处（去掉该空格），否则硬切（不拆实体与代理对）。切点落在行内代码
 * （之前有奇数个反引号）里时退到该段代码之前（它前面是空格就去掉空格）；代码段从行首开始、本身就超长时只能切开。
 */
function cut(s: string, max: number): [string, string] {
  const sp = s.lastIndexOf(" ", max);
  let at = sp > max / 2 ? sp : safeCut(s, max);
  let skip = sp > max / 2 ? 1 : 0;
  const ticks = (s.slice(0, at).match(/`/g) ?? []).length;
  if (ticks % 2 === 1) {
    const open = s.lastIndexOf("`", at - 1);
    if (open > 0) {
      const spaced = s[open - 1] === " " && open > 1;
      at = spaced ? open - 1 : open;
      skip = spaced ? 1 : 0;
    }
  }
  let rest = s.slice(at + skip);
  // 剩下的部分会成为下一段的行首：0–3 个空格加 3 个以上反引号 / 波浪号会被当成围栏，在串前插 U+200B
  const lead = /^ {0,3}(?=`{3}|~{3})/.exec(rest);
  if (lead) rest = `${lead[0]}${ZWSP}${rest.slice(lead[0].length)}`;
  return [s.slice(0, at), rest];
}

/** Most tables Lark renders in one rich text component. */
export const MAX_TABLES = 4;

/** Cells of a table row split on unescaped pipes; undefined when the line has no pipe. */
function rowCells(line: string): string[] | undefined {
  let t = line.trim();
  if (!/(^|[^\\])\|/.test(t)) return undefined;
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}

const tableLine = (l: string) => !/^\s{4,}/.test(l) && !/^\s*>/.test(l);

/**
 * The GFM tables among card Markdown lines, outside code fences: start index → end index
 * (exclusive). A header row, a delimiter row with as many cells, then rows with a pipe up to a
 * blank line.
 */
function findTables(lines: string[]): Map<number, number> {
  const found = new Map<number, number>();
  let fence: Fence | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (fence !== undefined) {
      if (fenceCloses(line, fence)) fence = undefined;
      continue;
    }
    fence = fenceOpener(line);
    if (fence !== undefined || !tableLine(line)) continue;
    const head = rowCells(line);
    const next = lines[i + 1];
    const delim = next !== undefined && tableLine(next) ? rowCells(next) : undefined;
    if (!head || !delim || delim.length !== head.length) continue;
    if (!delim.every((c) => /^:?-+:?$/.test(c))) continue;
    let j = i + 2;
    while (j < lines.length) {
      const l = lines[j] as string;
      if (l.trim() === "" || !tableLine(l) || fenceOpener(l) || !rowCells(l)) break;
      j++;
    }
    found.set(i, j);
    i = j - 1;
  }
  return found;
}

interface SplitState {
  limit: number;
  out: string[];
  /** Tables in the current part (Lark renders at most MAX_TABLES per component). */
  count: number;
  cur: string[];
  len: number;
  /** Currently open code fence (matches `toCardMarkdown` rules). */
  open: Fence | undefined;
}

const fenceOpenerText = (f: Fence) => f.char.repeat(f.len) + f.info;
const fenceCloserText = (f: Fence) => f.char.repeat(f.len);
const linesSize = (ls: string[]) => ls.join("\n").length;

function pushSplitLine(state: SplitState, line: string): void {
  state.len += (state.cur.length > 0 ? 1 : 0) + line.length;
  state.cur.push(line);
}

function availableRoom(state: SplitState, reserve = 0): number {
  return state.limit - reserve - (state.cur.length > 0 ? state.len + 1 : 0);
}

function flushSplitPart(state: SplitState, final = false): void {
  const lines = [...state.cur];
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  if (state.open !== undefined && !final) lines.push(fenceCloserText(state.open));
  const s = lines.join("\n");
  const emptyBlock =
    state.open !== undefined &&
    lines.length === 2 &&
    lines[0] === fenceOpenerText(state.open) &&
    !final;
  if (s.trim() !== "" && !emptyBlock) state.out.push(s);
  state.cur = [];
  state.len = 0;
  state.count = 0;
  if (state.open !== undefined && !final) pushSplitLine(state, fenceOpenerText(state.open));
}

function appendSplitLongLine(state: SplitState, line: string, reserve: number): void {
  let rest = line;
  while (rest.length > 0) {
    if (availableRoom(state, reserve) < Math.min(rest.length, 8)) flushSplitPart(state);
    const r = availableRoom(state, reserve);
    if (rest.length <= r) {
      pushSplitLine(state, rest);
      break;
    }
    const [piece, remainder] = cut(rest, r);
    pushSplitLine(state, piece);
    rest = remainder;
    flushSplitPart(state);
  }
}

function appendSplitLine(state: SplitState, line: string): void {
  const opens = state.open === undefined ? fenceOpener(line) : undefined;
  const closes = state.open !== undefined && fenceCloses(line, state.open);
  const inside = opens ?? (closes ? undefined : state.open);
  // Reserve room for appending a closing fence (newline + fence length).
  const reserve = inside !== undefined ? inside.len + 1 : 0;
  const reopenCost = state.open !== undefined ? fenceOpenerText(state.open).length + 1 : 0;
  if (line.length <= availableRoom(state, reserve)) {
    pushSplitLine(state, line);
  } else if (state.cur.length > 0 && line.length <= state.limit - reserve - reopenCost) {
    flushSplitPart(state);
    pushSplitLine(state, line);
  } else {
    appendSplitLongLine(state, line, reserve);
  }
  if (opens !== undefined) state.open = opens;
  else if (closes) state.open = undefined;
}

/**
 * A table (never inside a fence): whole in the current part when it fits, else whole in a new
 * part, else split by rows with the header and delimiter rows repeated in every part.
 */
function appendSplitTable(state: SplitState, rows: string[]): void {
  const head = rows.slice(0, 2);
  if (
    state.cur.length > 0 &&
    (state.count >= MAX_TABLES || linesSize(rows) > availableRoom(state))
  ) {
    flushSplitPart(state);
  }
  if (linesSize(rows) <= availableRoom(state)) {
    for (const r of rows) pushSplitLine(state, r);
    state.count++;
    return;
  }
  for (const r of head) pushSplitLine(state, r);
  state.count++;
  for (const r of rows.slice(2)) {
    if (r.length > availableRoom(state)) {
      flushSplitPart(state);
      for (const h of head) pushSplitLine(state, h);
      state.count++;
    }
    if (r.length <= availableRoom(state)) pushSplitLine(state, r);
    else appendSplitLine(state, r);
  }
}

/**
 * Splits converted card Markdown into chunks of at most `limit` UTF-16 code units, packing by line
 * (trimming leading/trailing blank lines), breaking long lines at spaces when possible, and
 * closing/reopening code fences across split boundaries.
 */
export function splitMarkdown(text: string, limit: number): string[] {
  const lines = text.split("\n");
  const tables = findTables(lines);
  if (text.length <= limit && tables.size <= MAX_TABLES) return [text];
  const state: SplitState = { limit, out: [], count: 0, cur: [], len: 0, open: undefined };
  for (let i = 0; i < lines.length; i++) {
    const end = tables.get(i);
    if (end !== undefined) {
      appendSplitTable(state, lines.slice(i, end));
      i = end - 1;
      continue;
    }
    appendSplitLine(state, lines[i] as string);
  }
  flushSplitPart(state, true);
  return state.out;
}
