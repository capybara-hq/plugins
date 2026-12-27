/**
 * Sanitizer for agent-produced HTML (the html previewer and docx). The embed holds an embed token,
 * so the output must stay inert: no script, no event handlers, no navigation, no network loads.
 *
 * Layers, each enough on its own for its class of attack:
 * 1. DOMPurify with an explicit config: drops script, frames, plugins, forms, meta, base,
 *    link, MathML and every `on*` attribute; checks URL attributes against its scheme allowlist.
 * 2. Our hooks: every URL-bearing attribute is removed unless it is inline media (`data:image/…`
 *    and friends) or an in-document fragment; links keep their text and get the URL as `title`
 *    instead of an `href`, so nothing can navigate the single-page embed.
 * 3. CSS (the `<style>` elements and `style` attributes) goes through a CSS Syntax Level 3
 *    tokenizer: declarations and at-rules whose tokens could load anything (`@import`, `url()`,
 *    `image-set()`, `src()`, …) or run anything (`expression()`) are dropped, then the result is
 *    re-tokenized and dropped whole if a single such token is left. Tokenization is context free,
 *    so escapes (`\40import`, `u\72l(`) and comments cannot hide a load from this check.
 * 4. The result is never serialized and re-parsed (no mXSS round trip): DOMPurify returns nodes
 *    and we append those nodes into a shadow root, so the page's styles cannot reach the embed UI.
 * The embed CSP blocks external loads as well; detection here drives the "not loaded" notice.
 */
export { sanitizeCss } from "./sanitize/css.js";
export { type SanitizedHtml, sanitizeHtml } from "./sanitize/html.js";
export { mountSanitized } from "./sanitize/mount.js";
export { normalizeUrl, refKind, srcsetUrls } from "./sanitize/url.js";
