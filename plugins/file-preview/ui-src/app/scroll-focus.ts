/** Keep native keyboard scrolling and Tab navigation on the element that actually scrolls. */
export function enableScrollFocus(
  scroller: HTMLElement,
  content: Element,
  label: string,
  lifetime: AbortSignal,
): () => void {
  let active = false;
  const clear = () => {
    if (!active) return;
    active = false;
    scroller.removeAttribute("tabindex");
    scroller.removeAttribute("role");
    scroller.removeAttribute("aria-label");
    scroller.classList.remove("cap-scroll-region");
  };
  const update = () => {
    if (lifetime.aborted) return;
    const overflows =
      scroller.scrollWidth > scroller.clientWidth || scroller.scrollHeight > scroller.clientHeight;
    if (!overflows) {
      clear();
      return;
    }
    if (active) return;
    active = true;
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", label);
    scroller.classList.add("cap-scroll-region");
  };
  if (lifetime.aborted) return update;
  update();
  // A panel resize changes the viewport, while wrapping and late image loads change the content.
  const view = scroller.ownerDocument.defaultView;
  let observer: ResizeObserver | undefined;
  if (view?.ResizeObserver) {
    observer = new view.ResizeObserver(update);
    observer.observe(scroller);
    observer.observe(content);
  } else {
    view?.addEventListener("resize", update, { signal: lifetime });
  }
  lifetime.addEventListener(
    "abort",
    () => {
      observer?.disconnect();
      clear();
    },
    { once: true },
  );
  return update;
}
