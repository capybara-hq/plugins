/**
 * URL normalization, scheme classification, inline media checks, and HTML srcset parsing.
 */

export type RefKind = "empty" | "fragment" | "inline" | "remote" | "script" | "other";

/**
 * The URL as the WHATWG URL parser reads it before looking for a scheme: C0 controls and spaces
 * trimmed from the two ends only, tab / LF / CR removed anywhere, then lowercased. Any other
 * control or space inside (`d\1 ata:`, `da ta:`) stays, so the value is no scheme at all: a
 * relative, same-origin URL, which is a load.
 */
export function normalizeUrl(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser's own trim set
      .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
      .replace(/[\t\n\r]/g, "")
      .toLowerCase()
  );
}

/**
 * Classifies a URL the way a browser resolves it (see `normalizeUrl`). A local reference is only
 * a value whose raw first character is `#` (CSS and svg treat exactly that as same-document);
 * `\1 #x` or ` #x` parse as relative URLs to the embed page, a load.
 */
export function refKind(value: string): RefKind {
  if (value.startsWith("#")) return "fragment";
  const v = normalizeUrl(value);
  if (v === "") return "empty";
  if (v.startsWith("data:")) return "inline";
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v);
  // relative and protocol-relative URLs resolve against the embed: a load like any other
  if (!scheme) return "remote";
  if (scheme[1] === "javascript" || scheme[1] === "vbscript") return "script";
  return ["http", "https", "ftp", "ftps", "ws", "wss"].includes(scheme[1] ?? "")
    ? "remote"
    : "other";
}

/**
 * Inline media an `<img>` / svg `<image>` / `poster` may show: a `data:image/` URL, never a
 * document. The embed's CSP allows `data:` for `img-src` only.
 */
export function isInlineMedia(value: string): boolean {
  return /^data:image\//.test(normalizeUrl(value));
}

/** `data:` audio and video: the CSP's `media-src 'self'` would block them, so they are dropped. */
export function isUnloadableMedia(value: string): boolean {
  return /^data:(audio|video)\//.test(normalizeUrl(value));
}

const SRCSET_WS = /[\t\n\f\r ]/;

/** Advances past a srcset candidate's descriptors to the next comma outside parentheses or EOF. */
function skipSrcsetDescriptors(srcset: string, start: number): number {
  // HTML spec "in parens": a boolean set by any `(` and cleared by the first `)`
  let inParens = false;
  let i = start;
  for (; i < srcset.length; i++) {
    const c = srcset[i];
    if (c === "(") inParens = true;
    else if (c === ")") inParens = false;
    else if (c === "," && !inParens) break;
  }
  return i;
}

/**
 * The candidate URLs of a `srcset`, split the way the HTML srcset parser does: a URL runs to the
 * next whitespace (trailing commas end the candidate), its descriptors to the next comma outside
 * parentheses. So commas inside a `data:` URL stay in the URL.
 */
export function srcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && (SRCSET_WS.test(srcset[i] ?? "") || srcset[i] === ",")) i++;
    if (i >= srcset.length) break;
    let end = i;
    while (end < srcset.length && !SRCSET_WS.test(srcset[end] ?? "")) end++;
    let url = srcset.slice(i, end);
    i = end;
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      i = skipSrcsetDescriptors(srcset, i);
    }
    if (url !== "") urls.push(url);
  }
  return urls;
}

/** Whether any candidate of a srcset is not an inline `data:` URL. */
export const srcsetIsExternal = (value: string): boolean =>
  srcsetUrls(value).some((u) => !normalizeUrl(u).startsWith("data:"));
