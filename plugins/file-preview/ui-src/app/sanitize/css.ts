/**
 * CSS token scanner and statement sanitizer: drops declarations and at-rules whose tokens could
 * load or execute anything, then re-tokenizes the output as a whole-output safety net.
 */
import { preprocess, type Tok, type TokType, tokenize } from "./css-tokenize.js";
import { refKind } from "./url.js";

/** Functions whose string arguments are URLs the browser loads. */
const URL_FUNCS = new Set([
  "url",
  "src",
  "image-set",
  "-webkit-image-set",
  "image",
  "-webkit-image",
  "cross-fade",
  "-webkit-cross-fade",
  "element",
  "-moz-element",
]);

/** Functions that can feed a URL function a value we cannot see. */
const OPAQUE_FUNCS = new Set(["var", "env", "attr", "if", "inherit"]);

export interface Verdict {
  bad: boolean;
  external: boolean;
}

interface TokenScanState extends Verdict {
  // depth of the innermost URL function we are in (0 = none), as a paren-depth count
  depth: number;
  urlDepth: number;
}

function checkRef(value: string, v: Verdict): void {
  const kind = refKind(value);
  if (kind === "inline" || kind === "fragment") return;
  v.bad = true;
  if (kind === "remote" || kind === "script") v.external = true;
}

function scanFuncToken(name: string, state: TokenScanState): void {
  state.depth++;
  if (name === "expression") {
    state.bad = true;
    state.external = true;
  }
  if (state.urlDepth > 0 && (OPAQUE_FUNCS.has(name) || name.startsWith("--"))) state.bad = true;
  if (URL_FUNCS.has(name) && state.urlDepth === 0) state.urlDepth = state.depth;
}

function scanToken(tok: Tok, state: TokenScanState): void {
  const name = tok.v.toLowerCase();
  switch (tok.t) {
    case "at":
      if (name === "import") {
        state.bad = true;
        state.external = true;
      }
      // registered fonts and properties can leak out of a shadow tree in some engines
      if (name === "font-face" || name === "property") state.bad = true;
      break;
    case "ident":
      if (name === "@import") {
        state.bad = true;
        state.external = true;
      } else if (name === "-moz-binding" || name === "behavior") state.bad = true;
      break;
    case "url":
      checkRef(tok.v, state);
      break;
    case "badurl":
      state.bad = true;
      break;
    case "str":
    case "badstr":
      if (state.urlDepth > 0) checkRef(tok.v, state);
      break;
    case "func":
      scanFuncToken(name, state);
      break;
    case "(":
    case "[":
      state.depth++;
      break;
    case ")":
    case "]":
      if (state.depth > 0) {
        if (state.depth === state.urlDepth) state.urlDepth = 0;
        state.depth--;
      }
      break;
    default:
      break;
  }
}

/** Whether any token in `toks` could load, import or run something. */
export function scanTokens(toks: Tok[]): Verdict {
  const state: TokenScanState = { bad: false, external: false, depth: 0, urlDepth: 0 };
  for (const tok of toks) scanToken(tok, state);
  return { bad: state.bad, external: state.external };
}

/** Opening and closing tokens of simple blocks; function tokens open a `(` block. */
function opener(t: TokType): string | undefined {
  if (t === "(" || t === "func") return "(";
  if (t === "[") return "[";
  if (t === "{") return "{";
  return undefined;
}

const CLOSER: Partial<Record<TokType, string>> = { ")": "(", "]": "[", "}": "{" };

function segmentIsAtRule(toks: Tok[], from: number, to: number): boolean {
  for (let k = from; k < to; k++) {
    const t = (toks[k] as Tok).t;
    if (t === "ws" || t === "comment" || t === "cdo" || t === "cdc") continue;
    return t === "at";
  }
  return false;
}

function isStatementBoundary(
  toks: Tok[],
  stack: string[],
  mode: "stylesheet" | "declarations",
  segStart: number,
  tok: Tok,
  k: number,
): boolean {
  if (stack.length > 0 && stack[stack.length - 1] !== "B") return false;
  if (tok.t === "{") return true;
  if (tok.t === "}") return stack.length > 0;
  if (tok.t !== ";") return false;
  // at the top of a stylesheet only an at-rule ends at `;`; a qualified rule's prelude runs on
  return stack.length > 0 || mode === "declarations" || segmentIsAtRule(toks, segStart, k);
}

function updateOpenStack(stack: string[], tok: Tok): void {
  const open = opener(tok.t);
  if (open !== undefined) stack.push(open);
  else if (CLOSER[tok.t] !== undefined && CLOSER[tok.t] === stack[stack.length - 1]) stack.pop();
}

function findMatchingBlockEnd(toks: Tok[], openIndex: number): number {
  const inner = ["B"];
  let m = openIndex + 1;
  for (; m < toks.length && inner.length > 0; m++) {
    const x = toks[m] as Tok;
    const open = opener(x.t);
    if (open !== undefined) inner.push(open);
    else if (x.t === "}" && inner[inner.length - 1] === "B") inner.pop();
    else if (CLOSER[x.t] !== undefined && CLOSER[x.t] === inner[inner.length - 1]) inner.pop();
  }
  return m;
}

function markRangeDropped(keep: boolean[], from: number, to: number): void {
  for (let d = from; d < to; d++) keep[d] = false;
}

function dropBadBlock(
  toks: Tok[],
  keep: boolean[],
  segStart: number,
  openIndex: number,
  state: { external: boolean },
): number {
  const m = findMatchingBlockEnd(toks, openIndex);
  if (scanTokens(toks.slice(openIndex, m)).external) state.external = true;
  markRangeDropped(keep, segStart, m);
  return m;
}

function dropStatement(keep: boolean[], segStart: number, k: number, tok: Tok | undefined): void {
  // a declaration or a statement at-rule, with its `;`; a block's `}` stays
  const end = tok?.t === ";" ? k + 1 : k;
  markRangeDropped(keep, segStart, end);
}

function rebuildKeptCss(src: string, toks: Tok[], keep: boolean[]): string {
  let text = "";
  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k] as Tok;
    if (keep[k]) text += src.slice(tok.start, tok.end);
  }
  return text;
}

/**
 * Drops the statements of `css` that could load or run anything and returns the rest.
 * `stylesheet` is a `<style>` body; `declarations` a `style` attribute. The structure pass follows
 * the CSS parser closely enough to keep the harmless rest; it is not the security boundary: the
 * whole-output token check at the end is.
 */
export function sanitizeCss(
  css: string,
  mode: "stylesheet" | "declarations",
): { text: string; external: boolean } {
  const src = preprocess(css);
  const toks = tokenize(src);
  const state = { external: false };
  const keep: boolean[] = toks.map(() => true);
  // open blocks: "B" a rule body (its `;` `{` `}` are statement boundaries), else "(" "[" "{"
  const stack: string[] = [];
  let segStart = 0;

  for (let k = 0; k <= toks.length; k++) {
    const tok = toks[k];
    if (tok !== undefined && !isStatementBoundary(toks, stack, mode, segStart, tok, k)) {
      updateOpenStack(stack, tok);
      continue;
    }
    const verdict = scanTokens(toks.slice(segStart, k));
    if (verdict.external) state.external = true;
    if (tok?.t === "{") {
      if (!verdict.bad) {
        stack.push("B");
        segStart = k + 1;
        continue;
      }
      // drop the prelude and its whole block
      const m = dropBadBlock(toks, keep, segStart, k, state);
      k = m - 1;
      segStart = m;
      continue;
    }
    if (verdict.bad) dropStatement(keep, segStart, k, tok);
    if (tok?.t === "}") stack.pop();
    segStart = k + 1;
  }

  const text = rebuildKeptCss(src, toks, keep);
  // the safety net: whatever the structure pass decided, no loading token may remain
  if (scanTokens(tokenize(text)).bad) return { text: "", external: true };
  return { text, external: state.external };
}
