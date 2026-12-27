/**
 * CSS Syntax Level 3 tokenizer (https://www.w3.org/TR/css-syntax-3/#tokenization).
 * Context-free tokenization ensures CSS escapes (`\40import`, `u\72l(`) and comments cannot hide
 * loads or script invocations from downstream scanning.
 */

export type TokType =
  | "ws"
  | "comment"
  | "str"
  | "badstr"
  | "url"
  | "badurl"
  | "ident"
  | "func"
  | "at"
  | "hash"
  | "num"
  | "delim"
  | "cdo"
  | "cdc"
  | ":"
  | ";"
  | ","
  | "["
  | "]"
  | "("
  | ")"
  | "{"
  | "}";

export interface Tok {
  t: TokType;
  start: number;
  end: number;
  /** Decoded value: string contents, url, ident / function / at-keyword name. */
  v: string;
}

/** CSS input preprocessing: newlines normalized, NUL and surrogates replaced. */
export function preprocess(css: string): string {
  return css
    .replace(/\r\n?|\f/g, "\n")
    .replaceAll(String.fromCharCode(0), "\uFFFD")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isHex = (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isIdentStart = (c: number) => isLetter(c) || c === 0x5f || c >= 0x80;
const isIdentChar = (c: number) => isIdentStart(c) || isDigit(c) || c === 0x2d;
const isWs = (c: number) => c === 0x0a || c === 0x09 || c === 0x20;
const isNonPrintable = (c: number) =>
  (c >= 0 && c <= 8) || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f;

/** Single-character tokens. */
const SINGLE: Record<string, TokType> = {
  "(": "(",
  ")": ")",
  ",": ",",
  ":": ":",
  ";": ";",
  "[": "[",
  "]": "]",
  "{": "{",
  "}": "}",
};

interface CssCursor {
  readonly s: string;
  readonly n: number;
  i: number;
}

const at = (cur: CssCursor, k: number): number => (k < cur.n ? cur.s.charCodeAt(k) : Number.NaN);

const validEscape = (cur: CssCursor, k: number): boolean =>
  at(cur, k) === 0x5c && at(cur, k + 1) !== 0x0a;

function startsIdent(cur: CssCursor, k: number): boolean {
  const c = at(cur, k);
  if (c === 0x2d) {
    return isIdentStart(at(cur, k + 1)) || at(cur, k + 1) === 0x2d || validEscape(cur, k + 1);
  }
  if (isIdentStart(c)) return true;
  return c === 0x5c && validEscape(cur, k);
}

function startsNumber(cur: CssCursor, k: number): boolean {
  const c = at(cur, k);
  if (c === 0x2b || c === 0x2d) {
    return isDigit(at(cur, k + 1)) || (at(cur, k + 1) === 0x2e && isDigit(at(cur, k + 2)));
  }
  if (c === 0x2e) return isDigit(at(cur, k + 1));
  return isDigit(c);
}

/** Consumes an escape sequence where `cur.i` points just past the backslash. */
function consumeEscape(cur: CssCursor): string {
  if (cur.i >= cur.n) return "\uFFFD";
  const c = at(cur, cur.i);
  if (isHex(c)) {
    let hex = "";
    while (hex.length < 6 && isHex(at(cur, cur.i))) hex += cur.s[cur.i++];
    if (isWs(at(cur, cur.i))) cur.i++;
    const cp = Number.parseInt(hex, 16);
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return "\uFFFD";
    return String.fromCodePoint(cp);
  }
  cur.i++;
  return String.fromCharCode(c);
}

function consumeIdentSeq(cur: CssCursor): string {
  let r = "";
  for (;;) {
    const c = at(cur, cur.i);
    if (isIdentChar(c)) r += cur.s[cur.i++];
    else if (validEscape(cur, cur.i)) {
      cur.i++;
      r += consumeEscape(cur);
    } else return r;
  }
}

function consumeBadUrlRemnants(cur: CssCursor): void {
  for (;;) {
    if (cur.i >= cur.n) return;
    if (at(cur, cur.i) === 0x29) {
      cur.i++;
      return;
    }
    if (validEscape(cur, cur.i)) {
      cur.i++;
      consumeEscape(cur);
    } else cur.i++;
  }
}

function consumeUrlTrailingWs(cur: CssCursor, start: number, v: string): Tok {
  while (isWs(at(cur, cur.i))) cur.i++;
  if (cur.i >= cur.n) return { t: "url", start, end: cur.i, v };
  if (at(cur, cur.i) === 0x29) {
    cur.i++;
    return { t: "url", start, end: cur.i, v };
  }
  consumeBadUrlRemnants(cur);
  return { t: "badurl", start, end: cur.i, v };
}

function consumeUrl(cur: CssCursor, start: number): Tok {
  let v = "";
  while (isWs(at(cur, cur.i))) cur.i++;
  for (;;) {
    if (cur.i >= cur.n) return { t: "url", start, end: cur.i, v };
    const c = at(cur, cur.i);
    if (c === 0x29) {
      cur.i++;
      return { t: "url", start, end: cur.i, v };
    }
    if (isWs(c)) return consumeUrlTrailingWs(cur, start, v);
    if (c === 0x22 || c === 0x27 || c === 0x28 || isNonPrintable(c)) {
      consumeBadUrlRemnants(cur);
      return { t: "badurl", start, end: cur.i, v };
    }
    if (c === 0x5c) {
      if (validEscape(cur, cur.i)) {
        cur.i++;
        v += consumeEscape(cur);
        continue;
      }
      consumeBadUrlRemnants(cur);
      return { t: "badurl", start, end: cur.i, v };
    }
    v += cur.s[cur.i++];
  }
}

function consumeIdentLike(cur: CssCursor, start: number): Tok {
  const name = consumeIdentSeq(cur);
  if (name.toLowerCase() === "url" && at(cur, cur.i) === 0x28) {
    cur.i++;
    while (isWs(at(cur, cur.i)) && isWs(at(cur, cur.i + 1))) cur.i++;
    const q = isWs(at(cur, cur.i)) ? at(cur, cur.i + 1) : at(cur, cur.i);
    if (q === 0x22 || q === 0x27) return { t: "func", start, end: cur.i, v: name };
    return consumeUrl(cur, start);
  }
  if (at(cur, cur.i) === 0x28) {
    cur.i++;
    return { t: "func", start, end: cur.i, v: name };
  }
  return { t: "ident", start, end: cur.i, v: name };
}

function consumeNumeric(cur: CssCursor, start: number): Tok {
  if (at(cur, cur.i) === 0x2b || at(cur, cur.i) === 0x2d) cur.i++;
  while (isDigit(at(cur, cur.i))) cur.i++;
  if (at(cur, cur.i) === 0x2e && isDigit(at(cur, cur.i + 1))) {
    cur.i++;
    while (isDigit(at(cur, cur.i))) cur.i++;
  }
  const e = at(cur, cur.i);
  if (e === 0x45 || e === 0x65) {
    if (isDigit(at(cur, cur.i + 1))) cur.i++;
    else if (
      (at(cur, cur.i + 1) === 0x2b || at(cur, cur.i + 1) === 0x2d) &&
      isDigit(at(cur, cur.i + 2))
    ) {
      cur.i += 2;
    }
    while (isDigit(at(cur, cur.i))) cur.i++;
  }
  if (startsIdent(cur, cur.i)) consumeIdentSeq(cur);
  else if (at(cur, cur.i) === 0x25) cur.i++;
  return { t: "num", start, end: cur.i, v: "" };
}

function consumeString(cur: CssCursor, start: number, quote: number): Tok {
  let v = "";
  for (;;) {
    if (cur.i >= cur.n) return { t: "str", start, end: cur.i, v };
    const c = at(cur, cur.i);
    if (c === quote) {
      cur.i++;
      return { t: "str", start, end: cur.i, v };
    }
    if (c === 0x0a) return { t: "badstr", start, end: cur.i, v };
    if (c === 0x5c) {
      if (cur.i + 1 >= cur.n) {
        cur.i++;
        continue;
      }
      if (at(cur, cur.i + 1) === 0x0a) {
        cur.i += 2;
        continue;
      }
      cur.i++;
      v += consumeEscape(cur);
      continue;
    }
    v += cur.s[cur.i++];
  }
}

function consumeComment(cur: CssCursor, start: number): Tok {
  const close = cur.s.indexOf("*/", cur.i + 2);
  cur.i = close === -1 ? cur.n : close + 2;
  return { t: "comment", start, end: cur.i, v: "" };
}

function consumeWhitespace(cur: CssCursor, start: number): Tok {
  while (isWs(at(cur, cur.i))) cur.i++;
  return { t: "ws", start, end: cur.i, v: "" };
}

function consumeHash(cur: CssCursor, start: number): Tok {
  cur.i++;
  if (isIdentChar(at(cur, cur.i)) || validEscape(cur, cur.i)) {
    const v = consumeIdentSeq(cur);
    return { t: "hash", start, end: cur.i, v };
  }
  return { t: "delim", start, end: cur.i, v: "#" };
}

function consumePlusOrDot(cur: CssCursor, start: number): Tok {
  if (startsNumber(cur, cur.i)) return consumeNumeric(cur, start);
  cur.i++;
  return { t: "delim", start, end: cur.i, v: cur.s[start] ?? "" };
}

function consumeMinus(cur: CssCursor, start: number): Tok {
  if (startsNumber(cur, cur.i)) return consumeNumeric(cur, start);
  if (at(cur, cur.i + 1) === 0x2d && at(cur, cur.i + 2) === 0x3e) {
    cur.i += 3;
    return { t: "cdc", start, end: cur.i, v: "" };
  }
  if (startsIdent(cur, cur.i)) return consumeIdentLike(cur, start);
  cur.i++;
  return { t: "delim", start, end: cur.i, v: "-" };
}

function consumeAtKeyword(cur: CssCursor, start: number): Tok {
  cur.i++;
  if (startsIdent(cur, cur.i)) {
    const v = consumeIdentSeq(cur);
    return { t: "at", start, end: cur.i, v };
  }
  return { t: "delim", start, end: cur.i, v: "@" };
}

function consumeBackslash(cur: CssCursor, start: number): Tok {
  if (validEscape(cur, cur.i)) return consumeIdentLike(cur, start);
  cur.i++;
  return { t: "delim", start, end: cur.i, v: "\\" };
}

function consumeDelimCodePoint(cur: CssCursor, start: number, c: number): Tok {
  // one code point (a surrogate pair stays together)
  cur.i += c >= 0xd800 && c <= 0xdbff && cur.i + 1 < cur.n ? 2 : 1;
  return { t: "delim", start, end: cur.i, v: cur.s.slice(start, cur.i) };
}

function nextToken(cur: CssCursor): Tok {
  const start = cur.i;
  const c = at(cur, cur.i);
  if (c === 0x2f && at(cur, cur.i + 1) === 0x2a) return consumeComment(cur, start);
  if (isWs(c)) return consumeWhitespace(cur, start);
  if (c === 0x22 || c === 0x27) {
    cur.i++;
    return consumeString(cur, start, c);
  }
  if (c === 0x23) return consumeHash(cur, start);
  const t = SINGLE[cur.s[cur.i] ?? ""];
  if (t !== undefined) {
    cur.i++;
    return { t, start, end: cur.i, v: "" };
  }
  if (c === 0x2b || c === 0x2e) return consumePlusOrDot(cur, start);
  if (c === 0x2d) return consumeMinus(cur, start);
  if (c === 0x3c && cur.s.startsWith("<!--", cur.i)) {
    cur.i += 4;
    return { t: "cdo", start, end: cur.i, v: "" };
  }
  if (c === 0x40) return consumeAtKeyword(cur, start);
  if (c === 0x5c) return consumeBackslash(cur, start);
  if (isDigit(c)) return consumeNumeric(cur, start);
  if (isIdentStart(c)) return consumeIdentLike(cur, start);
  return consumeDelimCodePoint(cur, start, c);
}

/** Tokenizes preprocessed CSS. `NaN` from `charCodeAt` past the end stands for EOF. */
export function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  const cur: CssCursor = { s, n: s.length, i: 0 };
  while (cur.i < cur.n) out.push(nextToken(cur));
  return out;
}
