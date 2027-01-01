import { Button, EmptyState, Icon, Spinner, Text } from "@capybara-hq/plugin-client";
import type { MemoryPageData } from "../page.js";
import { adminViewing, COPY, type Copy, canvasLabel } from "./i18n.js";
import { asPageData, LIST_DEFAULT_ABOVE, type Loaded } from "./page/data.js";
import { DetailPanel } from "./page/detail-panel.js";
import { GraphView } from "./page/graph-view.js";
import { ListView, SearchResults } from "./page/list-view.js";
import { State } from "./page/primitives.js";
import { MemoryToolbar } from "./page/toolbar.js";
import { useMemoryPage } from "./page/use-memory-page.js";

/**
 * The memory page (`org.page` "overview"): a top bar (agent, member for admins, search), the
 * directory neural tree on a canvas (or a list), and a side panel with the open memory.
 *
 * Data: the server view's `MemoryPageData`, then `more` until the cursor is null (nodes and edges
 * merged by id, so a page of data stays under the component data cap). The host replaces the
 * component's view with every action's view, so only data shaped like page data (with
 * `selection`) is adopted from `useView`; `open`, `search` and `more` answers are read from the
 * action result and never replace the page. Refusals come back as a toast the host shows.
 */

export { asPageData };

function emptyBodyCopy(data: MemoryPageData, editable: boolean): Copy {
  if (data.selection.agentId === null) return COPY.emptyBody;
  if (editable) return COPY.emptyAgent;
  return COPY.emptyOther;
}

function MemoryMainContent(props: {
  data: MemoryPageData;
  loaded: Loaded;
  editable: boolean;
  shown: "graph" | "list";
  agentName: string;
  reduced: boolean;
  openId: string | null;
  highlight: ReadonlySet<string> | null;
  fitSignal: number;
  t: (copy: Copy) => string;
  onOpen(id: string, trigger?: HTMLButtonElement | HTMLCanvasElement): void;
  onEscape(): void;
}) {
  const { nodes, edges } = props.loaded;
  if (nodes.length === 0) {
    return (
      <EmptyState
        size="panel"
        text={props.t(COPY.emptyTitle)}
        hint={props.t(emptyBodyCopy(props.data, props.editable))}
      />
    );
  }
  if (props.shown === "graph") {
    return (
      <GraphView
        nodes={nodes}
        edges={edges}
        agentLabel={props.agentName}
        motion={!props.reduced}
        selectedId={props.openId}
        highlight={props.highlight}
        fitSignal={props.fitSignal}
        onOpen={props.onOpen}
        onEscape={props.onEscape}
        label={props.t(canvasLabel(nodes.length))}
      />
    );
  }
  return (
    <ListView
      nodes={nodes}
      highlight={props.highlight}
      selectedId={props.openId}
      onOpen={props.onOpen}
    />
  );
}

export function MemoryPage() {
  const state = useMemoryPage();
  const { access, status, retry, t, loaded } = state;

  if (!access.atLeast("member")) {
    return <State icon="lock" title={t(COPY.noAccess)} />;
  }
  const data = loaded?.source ?? null;
  if (loaded === null || data === null) {
    if (status === "failed") {
      return (
        <State icon="circle-alert" title={t(COPY.failed)}>
          <Button onClick={retry}>{t(COPY.retry)}</Button>
        </State>
      );
    }
    return (
      <div className="cx-memory-state">
        <Spinner label={t(COPY.loading)} />
        <Text tone="muted">{t(COPY.loading)}</Text>
      </div>
    );
  }
  if (data.selection.agentId === null && data.agents.length === 0 && !data.canAdmin) {
    return <EmptyState text={t(COPY.emptyTitle)} hint={t(COPY.emptyBody)} />;
  }

  return <LoadedMemory state={state} loaded={loaded} data={data} />;
}
function LoadedMemory({
  state,
  loaded,
  data,
}: {
  state: ReturnType<typeof useMemoryPage>;
  loaded: Loaded;
  data: MemoryPageData;
}) {
  const { t, locale } = state;
  const editable = data.editable;
  const nodes = loaded.nodes;
  const shown: "graph" | "list" =
    state.mode ?? (data.total > LIST_DEFAULT_ABOVE ? "list" : "graph");
  const agentName = data.agents.find((a) => a.id === data.selection.agentId)?.name ?? "";
  const memberName =
    data.members?.find((m) => m.id === data.selection.accountId)?.name ?? data.selection.accountId;
  const highlight = state.hits === null ? null : new Set(state.hits.map((h) => h.id));
  const empty = nodes.length === 0;

  return (
    <div
      className="cx-memory-page"
      data-panel={state.openId !== null ? "open" : "closed"}
      data-empty={empty && state.hits === null ? "true" : "false"}
      data-cb-fill-body={(!empty || state.hits !== null) && !state.fullscreen ? "true" : undefined}
      data-fullscreen={state.fullscreen ? "true" : "false"}
    >
      <MemoryToolbar
        data={data}
        busy={state.busy}
        empty={empty}
        nodeCount={nodes.length}
        hasMore={loaded.cursor !== null}
        shown={shown}
        query={state.query}
        fullscreen={state.fullscreen}
        onSelect={(payload) => void state.select(payload)}
        onQueryChange={state.setQuery}
        onSubmitSearch={() => void state.runSearch(state.query)}
        onViewChange={state.setViewMode}
        searchInput={state.searchInput}
        onClear={state.clearSearch}
        onToggleFullscreen={state.toggleFullscreen}
      />

      {!editable ? (
        <div className="cx-memory-banner" role="note">
          <Icon name="admin" size={14} />
          <Text variant="small">{t(adminViewing(memberName))}</Text>
        </div>
      ) : null}
      {state.notice !== null ? (
        <div className="cx-memory-banner" data-tone="fail" role="alert">
          <Text variant="small" tone="fail">
            {state.notice}
          </Text>
        </div>
      ) : null}

      <div className="cx-memory-body">
        <div className="cx-memory-main">
          {state.hits !== null ? (
            <SearchResults
              hits={state.hits}
              onOpen={(id) => {
                state.requestFit();
                void state.open(id, state.searchInput.current);
              }}
              onClear={() => {
                state.clearSearch();
                state.searchInput.current?.focus();
              }}
            />
          ) : null}
          <MemoryMainContent
            data={data}
            loaded={loaded}
            editable={editable}
            shown={shown}
            agentName={agentName}
            reduced={state.reduced}
            openId={state.openId}
            highlight={highlight}
            fitSignal={state.fitSignal}
            t={t}
            onOpen={(id, trigger) => void state.open(id, trigger)}
            onEscape={state.closePanel}
          />
        </div>
        {state.openId !== null ? (
          <DetailPanel
            key={state.openId}
            panelRef={state.panelRef}
            detail={state.detail?.id === state.openId ? state.detail : null}
            editable={editable}
            canDelete={editable || data.canAdmin}
            locale={locale}
            onClose={state.closePanel}
            onOpen={(id) => void state.open(id, "related")}
            onSave={state.save}
            onDelete={state.remove}
          />
        ) : null}
      </div>
    </div>
  );
}
