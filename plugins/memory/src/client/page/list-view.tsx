import { Button, Text, useLocale } from "@capybara-hq/plugin-client";
import { useMemo } from "react";
import type { GraphNode, MemorySearchHit } from "../../page.js";
import { COPY, count, relative } from "../i18n.js";
import { compareNodePaths } from "./data.js";
import { TypeDot } from "./primitives.js";

/** The list view: every memory by path, grouped by type; a row opens the memory. */
export function ListView(props: {
  nodes: GraphNode[];
  highlight: ReadonlySet<string> | null;
  selectedId: string | null;
  onOpen(id: string, trigger: HTMLButtonElement): void;
}) {
  const { locale, t } = useLocale();
  const sorted = useMemo(() => [...props.nodes].sort(compareNodePaths), [props.nodes]);
  const rows = props.highlight === null ? sorted : sorted.filter((n) => props.highlight?.has(n.id));
  return (
    <div className="cx-memory-list" inert={props.highlight !== null}>
      <div className="cx-memory-list-head" aria-hidden="true">
        <span>{t(COPY.path)}</span>
        <span>{t(COPY.description)}</span>
        <span>{t(COPY.recalled)}</span>
        <span>{t(COPY.lastRecalled)}</span>
      </div>
      <ul className="cx-memory-rows">
        {rows.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className="cx-memory-row"
              data-memory-id={n.id}
              aria-current={n.id === props.selectedId ? "true" : undefined}
              onClick={(event) => props.onOpen(n.id, event.currentTarget)}
            >
              <span className="cx-memory-row-path">
                <TypeDot type={n.type} />
                {n.path}
              </span>
              <span className="cx-memory-row-desc">{n.description}</span>
              <span className="cx-memory-row-num">
                <span className="cx-memory-row-label">{t(COPY.recalled)} </span>
                {n.recalls}
              </span>
              <span className="cx-memory-row-num">
                <span className="cx-memory-row-label">{t(COPY.lastRecalled)} </span>
                {relative(n.lastRecalledAt, locale)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SearchResults(props: {
  hits: MemorySearchHit[];
  onOpen(id: string): void;
  onClear(): void;
}) {
  const { t } = useLocale();
  return (
    <section
      className="cx-memory-hits"
      aria-label={t(COPY.search)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        props.onClear();
      }}
    >
      <div className="cx-memory-hits-head">
        <Text variant="small" tone="muted">
          {props.hits.length === 0 ? t(COPY.noHits) : t(count(props.hits.length))}
        </Text>
        <Button variant="ghost" onClick={props.onClear}>
          {t(COPY.clearSearch)}
        </Button>
      </div>
      {props.hits.map((h) => (
        <button
          type="button"
          key={h.id}
          className="cx-memory-hit"
          onClick={() => props.onOpen(h.id)}
        >
          <span className="cx-memory-hit-path">{h.path}</span>
          <span className="cx-memory-hit-desc">{h.description}</span>
          {h.snippet !== "" ? <span className="cx-memory-hit-snippet">{h.snippet}</span> : null}
        </button>
      ))}
    </section>
  );
}
