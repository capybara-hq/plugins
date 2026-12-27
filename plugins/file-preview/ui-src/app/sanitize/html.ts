/**
 * HTML sanitizer built on DOMPurify with explicit allow/forbid config, URL-attribute hooks,
 * inline CSS cleaning, and SVG presentation-attribute token checks.
 */
import DOMPurify, {
  type Config,
  type UponSanitizeAttributeHookEvent,
  type UponSanitizeElementHookEvent,
} from "dompurify";
import { sanitizeCss, scanTokens } from "./css.js";
import { preprocess, tokenize } from "./css-tokenize.js";
import { isInlineMedia, isUnloadableMedia, refKind, srcsetIsExternal } from "./url.js";

export interface SanitizedHtml {
  /** The document's `<head>` and `<body>` elements, inert and adopted into the target document. */
  fragment: DocumentFragment;
  /** The document's `<style>` contents, cleaned of anything that loads or runs. */
  styles: string[];
  /**
   * Something that would have loaded or run was removed, so the notice "external resources and
   * scripts are not loaded" is true: a script element, an `on*` handler, a `javascript:` /
   * `vbscript:` URL, CSS `expression()`, a stylesheet link, a frame or plugin, or a remote or
   * relative `src` / `href` / `url()` / `@import`. Mere pointers (`ping`, `action`, `cite`) do not
   * count, nor do dropped `<meta>` / `<base>` / forms.
   */
  external: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Explicit DOMPurify config. Every option that matters is spelled out, not left to defaults.
 * - WHOLE_DOCUMENT: html input is a full document; its `<head>` styles must survive.
 * - RETURN_DOM_FRAGMENT: hand back nodes, never a string (no serialize / re-parse mXSS).
 * - USE_PROFILES: html + svg (+ filters). No MathML: it adds namespace-confusion surface and
 *   agent html rarely needs it.
 * - FORBID_TAGS: on top of DOMPurify's own refusals (script, iframe, object, embed, …), the
 *   elements that navigate, load, or hide content from the sanitizer.
 * - FORBID_ATTR: attributes that navigate, submit, or ping even without a URL check failing.
 */
const PURIFY_CONFIG: Config & { RETURN_DOM_FRAGMENT: true } = {
  WHOLE_DOCUMENT: true,
  RETURN_DOM_FRAGMENT: true,
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  FORBID_TAGS: [
    "script",
    "noscript",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "portal",
    "fencedframe",
    "form",
    "base",
    "meta",
    "link",
    "title",
    "template",
    "noembed",
    "noframes",
    "xmp",
    "plaintext",
    "math",
    "foreignobject",
    "use",
    "animate",
    "animatemotion",
    "animatetransform",
    "animatecolor",
    "set",
  ],
  FORBID_ATTR: [
    "action",
    "formaction",
    "formmethod",
    "formtarget",
    "formenctype",
    "formnovalidate",
    "form",
    "target",
    "ping",
    "download",
    "srcdoc",
    "manifest",
    "is",
    "attributename",
    // the top layer escapes the frame's clip: no script-free way to open popovers or dialogs
    "popover",
    "popovertarget",
    "popovertargetaction",
    "command",
    "commandfor",
    "interestfor",
    // media starting on its own is the page acting without the person
    "autoplay",
  ],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOW_DATA_ATTR: true,
  ALLOW_ARIA_ATTR: true,
  SAFE_FOR_XML: true,
  SANITIZE_DOM: true,
  KEEP_CONTENT: true,
};

/** Elements whose mere presence means the page wanted to run or load something we dropped. */
const LOADING_ELEMENTS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "fencedframe",
]);

/** Attributes that carry a URL the browser may load or follow. */
const URL_ATTRS = new Set([
  "src",
  "srcset",
  "imagesrcset",
  "href",
  "xlink:href",
  "poster",
  "background",
  "lowsrc",
  "dynsrc",
  "longdesc",
  "data",
  "code",
  "codebase",
  "archive",
  "classid",
  "icon",
  "action",
  "formaction",
  "ping",
  "cite",
  "profile",
  "usemap",
]);

/** URL attributes that only point somewhere (followed, pinged, cited): never a load on render. */
const POINTER_ATTRS = new Set([
  "action",
  "formaction",
  "ping",
  "cite",
  "longdesc",
  "profile",
  "usemap",
]);

/** Elements whose `href` is a link (followed on click) rather than a resource reference. */
const LINK_ELEMENTS = new Set(["a", "area"]);

/** Keeps the purify instance's per-call state: one instance per call, so no global hooks. */
interface Scan {
  external: boolean;
  links: WeakMap<Element, string>;
}

function handleUrlAttr(node: Element, name: string, value: string, scan: Scan): boolean {
  const tag = node.localName.toLowerCase();
  const kind = refKind(value);
  if ((name === "href" || name === "xlink:href") && LINK_ELEMENTS.has(tag)) {
    // a link keeps its text and shows where it pointed as a tooltip; it never navigates
    if (kind === "script") scan.external = true;
    if (kind === "remote" || /^(mailto|tel):/i.test(value.trim())) scan.links.set(node, value);
    return false;
  }
  if (name === "srcset" || name === "imagesrcset") {
    // candidate lists are not worth parsing: dropped; any non-inline candidate counts as external
    if (srcsetIsExternal(value)) scan.external = true;
    return false;
  }
  if (name === "src" || name === "href" || name === "xlink:href" || name === "poster") {
    if (isInlineMedia(value)) return true;
    // dropped like any other resource the preview cannot load, and reported
    if (isUnloadableMedia(value)) {
      scan.external = true;
      return false;
    }
    // svg paint servers and gradients reference each other by fragment
    if (name !== "src" && name !== "poster" && kind === "fragment") return true;
  }
  if ((kind === "remote" && !POINTER_ATTRS.has(name)) || kind === "script") scan.external = true;
  return false;
}

function onSanitizeElement(node: Node, data: UponSanitizeElementHookEvent, scan: Scan): void {
  const tag = data.tagName;
  if (LOADING_ELEMENTS.has(tag)) scan.external = true;
  if (tag === "link" && (node as Element).hasAttribute?.("href")) {
    scan.external = true;
  }
  // a link without href never reaches the attribute hook (the element is dropped), but its
  // imagesrcset would have preloaded images
  if (tag === "link") {
    const set = (node as Element).getAttribute?.("imagesrcset");
    if (set != null && srcsetIsExternal(set)) scan.external = true;
  }
}

function onSanitizeAttribute(
  node: Element,
  data: UponSanitizeAttributeHookEvent,
  scan: Scan,
): void {
  const name = data.attrName;
  // every `on*` attribute is an event handler; DOMPurify drops it, the notice must say so
  if (name.startsWith("on")) {
    scan.external = true;
    data.keepAttr = false;
    return;
  }
  if (URL_ATTRS.has(name)) {
    data.keepAttr = handleUrlAttr(node, name, data.attrValue, scan);
    return;
  }
  if (name === "style") {
    const css = sanitizeCss(data.attrValue, "declarations");
    if (css.external) scan.external = true;
    if (css.text.trim() === "") data.keepAttr = false;
    else data.attrValue = css.text;
    return;
  }
  // svg presentation attributes (fill, filter, clip-path, mask, marker-*, cursor) take url()
  if (node.namespaceURI === SVG_NS) {
    const verdict = scanTokens(tokenize(preprocess(data.attrValue)));
    if (verdict.bad) {
      if (verdict.external) scan.external = true;
      data.keepAttr = false;
    }
  }
}

function onAfterSanitizeAttributes(node: Element, scan: Scan): void {
  if (node.nodeType !== 1) return;
  const href = scan.links.get(node);
  if (href !== undefined && !node.hasAttribute("title")) node.setAttribute("title", href);
}

/** Runs DOMPurify over a whole html document and returns inert nodes for `doc`. */
export function sanitizeHtml(html: string, doc: Document): SanitizedHtml {
  const win = doc.defaultView;
  if (!win) throw new Error("sanitizeHtml needs a document with a window");
  const purify = DOMPurify(win);
  // an unsupported environment would hand the input back unsanitized: refuse instead
  if (!purify.isSupported) throw new Error("This browser cannot sanitize html");
  const scan: Scan = { external: false, links: new WeakMap() };

  purify.addHook("uponSanitizeElement", (node, data) => onSanitizeElement(node, data, scan));
  purify.addHook("uponSanitizeAttribute", (node, data) => onSanitizeAttribute(node, data, scan));
  purify.addHook("afterSanitizeAttributes", (node) => onAfterSanitizeAttributes(node, scan));

  const fragment = purify.sanitize(html, PURIFY_CONFIG);

  // the styles leave the tree: they are cleaned and mounted as the shadow root's own `<style>`s
  const styles: string[] = [];
  for (const style of Array.from(fragment.querySelectorAll("style"))) {
    const css = sanitizeCss(style.textContent ?? "", "stylesheet");
    if (css.external) scan.external = true;
    if (css.text.trim() !== "") styles.push(css.text);
    style.remove();
  }

  return { fragment: doc.adoptNode(fragment), styles, external: scan.external };
}
