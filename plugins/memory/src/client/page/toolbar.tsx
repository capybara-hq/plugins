import { Button, Icon, Segmented, Select, Text, useLocale } from "@capybara-hq/plugin-client";
import type { FormEvent, RefObject } from "react";
import type { MemoryPageData } from "../../page.js";
import { COPY, count, loadingMore } from "../i18n.js";

export interface MemoryToolbarProps {
  data: MemoryPageData;
  busy: boolean;
  empty: boolean;
  nodeCount: number;
  hasMore: boolean;
  shown: "graph" | "list";
  query: string;
  fullscreen: boolean;
  onSelect(payload: Record<string, string>): void;
  onQueryChange(query: string): void;
  onSubmitSearch(): void;
  onViewChange(mode: "graph" | "list"): void;
  searchInput: RefObject<HTMLInputElement | null>;
  onClear(): void;
  onToggleFullscreen(): void;
}

export function MemoryToolbar(props: MemoryToolbarProps) {
  const { t } = useLocale();
  const { data, busy, empty, shown, fullscreen } = props;
  const countLabel = props.hasMore
    ? t(loadingMore(props.nodeCount, data.total))
    : t(count(Math.max(data.total, props.nodeCount)));
  const fullscreenLabel = fullscreen ? t(COPY.exitFullscreen) : t(COPY.fullscreen);

  return (
    <form
      className="cx-memory-toolbar"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        props.onSubmitSearch();
      }}
    >
      <div className="cx-memory-field">
        <span className="cx-memory-field-label">{t(COPY.agent)}</span>
        <Select
          value={data.selection.agentId ?? ""}
          aria-label={t(COPY.agent)}
          placeholder="—"
          disabled={busy || data.agents.length === 0}
          options={data.agents.map((a) => ({ value: a.id, label: a.name }))}
          onChange={(e) =>
            props.onSelect({ agentId: e.target.value, accountId: data.selection.accountId })
          }
        />
      </div>
      {data.canAdmin && data.members !== undefined ? (
        <div className="cx-memory-field">
          <span className="cx-memory-field-label">{t(COPY.member)}</span>
          <Select
            value={data.selection.accountId}
            aria-label={t(COPY.member)}
            disabled={busy}
            options={data.members.map((m) => ({ value: m.id, label: m.name }))}
            onChange={(e) => props.onSelect({ accountId: e.target.value })}
          />
        </div>
      ) : null}
      {empty ? null : (
        <div className="cx-memory-search">
          <Icon name="search" size={14} />
          <input
            className="cx-memory-input"
            type="search"
            ref={props.searchInput}
            value={props.query}
            placeholder={t(COPY.searchPlaceholder)}
            aria-label={t(COPY.search)}
            maxLength={500}
            disabled={data.selection.agentId === null}
            onChange={(e) => props.onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") props.onClear();
            }}
          />
        </div>
      )}
      <div className="cx-memory-toolbar-end">
        <Text variant="small" tone="muted">
          {countLabel}
        </Text>
        {empty ? null : (
          <Segmented
            label={t(COPY.view)}
            options={[
              { value: "graph", label: t(COPY.graph) },
              { value: "list", label: t(COPY.list) },
            ]}
            value={shown}
            onChange={(value) => {
              if (value === "graph" || value === "list") props.onViewChange(value);
            }}
          />
        )}
        <Button
          variant="ghost"
          title={fullscreenLabel}
          aria-label={fullscreenLabel}
          onClick={props.onToggleFullscreen}
        >
          <Icon name={fullscreen ? "minimize-2" : "maximize-2"} size={16} />
        </Button>
      </div>
    </form>
  );
}
