import { Icon, Text, useLocale } from "@capybara-hq/plugin-client";
import type { ReactNode } from "react";
import type { GraphNode } from "../../page.js";
import { TYPES } from "../graph.js";
import { COPY, TYPE_LABEL } from "../i18n.js";

export function State(props: { icon: string; title: string; body?: string; children?: ReactNode }) {
  return (
    <div className="cx-memory-state">
      <span className="cx-memory-state-icon" aria-hidden="true">
        <Icon name={props.icon} size={16} />
      </span>
      <Text variant="h3">{props.title}</Text>
      {props.body !== undefined ? <Text tone="muted">{props.body}</Text> : null}
      {props.children}
    </div>
  );
}

export function TypeDot({ type }: { type: GraphNode["type"] }) {
  return <span className="cx-memory-dot" data-type={type} aria-hidden="true" />;
}

export function Legend() {
  const { t } = useLocale();
  return (
    <div className="cx-memory-legend" aria-hidden="true">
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
        <span className="cx-memory-legend-item">{t(COPY.sizeLegend)}</span>
        <span className="cx-memory-legend-item">{t(COPY.glowLegend)}</span>
      </div>
    </div>
  );
}
