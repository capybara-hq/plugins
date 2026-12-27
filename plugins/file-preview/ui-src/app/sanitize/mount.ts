/**
 * Shadow DOM mounting for sanitized HTML documents: isolates page styles and contains fixed boxes.
 */
import type { SanitizedHtml } from "./html.js";

/** The host page's own frame around a sanitized document: clips it and contains fixed boxes. */
const FRAME_STYLE =
  "position:relative;contain:layout paint style;isolation:isolate;overflow:auto;height:100%";

/**
 * The document renders as it would on its own (light canvas, browser default font), not in the
 * embed's theme: `all: initial` stops the embed's inherited color and font at the host.
 */
const HOST_CSS =
  ":host{all:initial;display:block;min-height:100%;color:CanvasText;background:Canvas;color-scheme:light}";

/**
 * Mounts a sanitized document into a shadow root under `root`: its `<head>` / `<body>` inside an
 * `<html>` element, so the page's `html` / `body` rules match there and nowhere else. The frame
 * around the host lives in the light DOM where page CSS cannot reach it; `contain: paint` keeps
 * `position: fixed` boxes inside it, so a page cannot draw over the embed's own controls.
 */
export function mountSanitized(root: HTMLElement, result: SanitizedHtml): ShadowRoot {
  const doc = root.ownerDocument;
  const frame = doc.createElement("div");
  frame.className = "cap-html-frame";
  frame.style.cssText = FRAME_STYLE;
  const host = doc.createElement("div");
  host.className = "cap-html-host";
  frame.append(host);
  root.append(frame);
  const shadow = host.attachShadow({ mode: "open" });
  const base = doc.createElement("style");
  base.textContent = HOST_CSS;
  const page = result.styles.map((css) => {
    const el = doc.createElement("style");
    el.textContent = css;
    return el;
  });
  const htmlEl = doc.createElement("html");
  htmlEl.append(result.fragment);
  shadow.append(base, ...page, htmlEl);
  return shadow;
}
