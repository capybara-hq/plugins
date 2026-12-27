import { Icon, useLocale } from "@capybara-hq/plugin-client";
import { useEffect, useId, useRef, useState } from "react";
import { type Camera, type Sim, TYPES } from "./graph.js";
import { COPY, TYPE_LABEL } from "./i18n.js";

import { TypeDot } from "./page/primitives.js";

function Legend({ id }: { id: string }) {
  const { locale, t } = useLocale();
  return (
    <div className="cx-memory-legend" id={id} lang={locale}>
      <div className="cx-memory-legend-row">
        {TYPES.map((type) => (
          <span key={type} className="cx-memory-legend-item">
            <TypeDot type={type} />
            {t(TYPE_LABEL[type])}
          </span>
        ))}
      </div>
      <div className="cx-memory-legend-row">
        <span className="cx-memory-legend-item">
          <span className="cx-memory-legend-line" data-kind="link" />
          {t(COPY.linkLegend)}
        </span>
        <span className="cx-memory-legend-item">
          <span className="cx-memory-legend-line" data-kind="semantic" />
          {t(COPY.semanticLegend)}
        </span>
      </div>
      <div className="cx-memory-legend-row">
        <span className="cx-memory-legend-item">
          <span className="cx-memory-key" aria-hidden="true" />
          {t(COPY.sizeLegend)}
        </span>
        <span className="cx-memory-legend-item">
          <span className="cx-memory-key" data-kind="brightness" aria-hidden="true" />
          {t(COPY.glowLegend)}
        </span>
      </div>
      <div className="cx-memory-hints">
        <span>{t(COPY.dragHint)}</span>
        <span>{t(COPY.keyHint)}</span>
      </div>
    </div>
  );
}

/** Keep the controls inside the stage, including when the legend needs to scroll. */
export function GraphControls({ onZoom, onFit }: { onZoom(factor: number): void; onFit(): void }) {
  const { t } = useLocale();
  const id = useId();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) setOpen(false);
    };
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      ref.current?.querySelector<HTMLElement>("[aria-expanded]")?.focus();
      setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, [open]);

  return (
    <div className="cx-memory-controls" ref={ref}>
      <div className="cx-memory-tools">
        <button
          type="button"
          className="cx-memory-tool"
          aria-label={t(COPY.controls)}
          title={t(COPY.controls)}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
        >
          <span className="cx-memory-controls-icon" aria-hidden="true">
            {TYPES.map((type) => (
              <TypeDot key={type} type={type} />
            ))}
          </span>
          <span className="cx-memory-controls-label">{t(COPY.legend)}</span>
          <Icon name={open ? "chevron-up" : "chevron-down"} size={12} />
        </button>
        <span className="cx-memory-divider" aria-hidden="true" />
        <button
          type="button"
          className="cx-memory-tool"
          title={t(COPY.zoomOut)}
          aria-label={t(COPY.zoomOut)}
          onClick={() => onZoom(0.8)}
        >
          <Icon name="zoom-out" size={16} />
        </button>
        <button
          type="button"
          className="cx-memory-tool"
          title={t(COPY.zoomIn)}
          aria-label={t(COPY.zoomIn)}
          onClick={() => onZoom(1.25)}
        >
          <Icon name="zoom-in" size={16} />
        </button>
        <button
          type="button"
          className="cx-memory-tool"
          title={t(COPY.fit)}
          aria-label={t(COPY.fit)}
          onClick={onFit}
        >
          {t(COPY.fitShort)}
        </button>
      </div>
      {open ? <Legend id={id} /> : null}
    </div>
  );
}

export function setCompactControls(stage: HTMLElement, availableWidth: number) {
  const compact = availableWidth < 280 ? "true" : "false";
  if (stage.dataset.compact !== compact) {
    // A zoom action can shrink the free strip and hide its own focused button.
    if (compact === "true" && stage.querySelector(".cx-memory-tool:focus")) {
      stage
        .querySelector<HTMLElement>('.cx-memory-tool[aria-expanded="false"]')
        ?.focus({ preventScroll: true });
    }
    stage.dataset.compact = compact;
  }
}

export function selectionPoint(sim: Sim, id: string | null, camera: Camera) {
  const node = id === null ? undefined : sim.nodes[sim.index.get(id) ?? -1];
  return node && { x: node.x * camera.k + camera.x, y: node.y * camera.k + camera.y, r: node.r };
}

export function navigationTarget(key: string, order: number[], current: number) {
  const at = order.indexOf(current);
  if (key === "ArrowRight" || key === "ArrowDown") return order[(at + 1) % order.length] ?? -1;
  if (key === "ArrowLeft" || key === "ArrowUp")
    return order[(Math.max(at, 0) - 1 + order.length) % order.length] ?? -1;
  if (key === "Home") return order[0] ?? -1;
  if (key === "End") return order[order.length - 1] ?? -1;
  return undefined;
}
