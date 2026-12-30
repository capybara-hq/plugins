export interface ScrollRegion {
  scroller: HTMLElement;
  content: Element;
  label: string;
}

function setScrollable({ scroller, label }: ScrollRegion, active: boolean): void {
  if (scroller.classList.contains("cap-scroll-region") === active) return;
  if (active) {
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", label);
    scroller.classList.add("cap-scroll-region");
  } else {
    scroller.removeAttribute("tabindex");
    scroller.removeAttribute("role");
    scroller.removeAttribute("aria-label");
    scroller.classList.remove("cap-scroll-region");
  }
}

/** Share one observer and one lifetime across the document frame and all its tables. */
export function enableScrollRegions(regions: ScrollRegion[], lifetime: AbortSignal): () => void {
  const update = () => {
    if (lifetime.aborted) return;
    for (const region of regions) {
      const { scroller } = region;
      const wide = scroller.scrollWidth > scroller.clientWidth;
      setScrollable(region, wide || scroller.scrollHeight > scroller.clientHeight);
    }
  };
  if (lifetime.aborted) return update;
  update();
  // A panel resize changes the viewport, while wrapping and late image loads change the content.
  const view = regions[0]?.scroller.ownerDocument.defaultView;
  let observer: ResizeObserver | undefined;
  if (view?.ResizeObserver) {
    observer = new view.ResizeObserver(update);
    for (const { scroller, content } of regions) {
      observer.observe(scroller);
      observer.observe(content);
    }
  } else {
    view?.addEventListener("resize", update, { signal: lifetime });
  }
  lifetime.addEventListener(
    "abort",
    () => {
      observer?.disconnect();
      for (const region of regions) setScrollable(region, false);
    },
    { once: true },
  );
  return update;
}

/** Keep native keyboard scrolling and Tab navigation on the element that actually scrolls. */
export function enableScrollFocus(
  scroller: HTMLElement,
  content: Element,
  label: string,
  lifetime: AbortSignal,
): () => void {
  return enableScrollRegions([{ scroller, content, label }], lifetime);
}
