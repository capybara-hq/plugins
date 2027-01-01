import {
  AvatarStack,
  type AvatarStackItem,
  Badge,
  Board,
  type BoardCard as BoardCardShape,
  EmptyState,
  FilterChip,
  ListPage,
  type PageAction,
  Stack,
  StatusMark,
  Text,
  useNavigate,
  usePageParams,
} from "@capybara-hq/plugin-client";
import { type ReactNode, useEffect, useState, useTransition } from "react";
import type { BoardCard, ItemFilter, ItemTypeInfo, ProjectHeader } from "../page/contract.js";
import { cardColumnId, resolveBoardDrop } from "./board-drop.js";
import { COPY, PRIORITY_LABEL } from "./i18n.js";
import { ItemForm } from "./item-form.js";
import {
  isNotFound,
  isOverdue,
  pageHref,
  useCollabAction,
  useCollabQuery,
  useT,
} from "./shared.js";

/** The value of the type scope that shows every type (board and list). */
const ALL_TYPES = "";

// Match the query's filter length limit and keep NUL out of text parameters.
function filterText(value: string | undefined) {
  const text = value?.replaceAll("\0", "").slice(0, 200);
  // A supplementary character may straddle the server's 200 UTF-16 unit limit.
  return text?.replace(/[\uD800-\uDBFF]$/u, "") || undefined;
}

/** The filters a project page reads from its params (`type`, `mine=1`, `q`). */
export function useProjectFilter(): { type: string | undefined; filter: ItemFilter } {
  const params = usePageParams();
  const q = filterText(params.q);
  return {
    type: filterText(params.type),
    filter: {
      ...(params.mine === "1" && { responsible: "me" }),
      ...(q !== undefined && { q }),
    },
  };
}

function buildProjectActions(
  projectKey: string,
  hasProject: boolean,
  canEdit: boolean,
  t: ReturnType<typeof useT>,
  onCreate: () => void,
): PageAction[] {
  const actions: PageAction[] = [
    {
      label: t(COPY.settings),
      variant: "default",
      href: pageHref({ project: projectKey, settings: "1" }),
    },
  ];
  if (canEdit && hasProject) {
    actions.push({
      label: t(COPY.newItem),
      icon: "plus",
      variant: "primary",
      onSelect: onCreate,
    });
  }
  return actions;
}

function buildTypeOptions(
  types: readonly ItemTypeInfo[],
  counts: Record<string, number> | undefined,
  t: ReturnType<typeof useT>,
) {
  const totalCount =
    counts !== undefined ? Object.values(counts).reduce((sum, n) => sum + n, 0) : undefined;
  return [
    {
      value: ALL_TYPES,
      label: t(COPY.allTypes),
      ...(totalCount !== undefined && { count: totalCount }),
    },
    ...types.map((ty) => ({
      value: ty.key,
      label: t(ty.name),
      ...(counts !== undefined && { count: counts[ty.key] ?? 0 }),
    })),
  ];
}

function usePreservedProjectTypes(
  projectKey: string,
  propTypes: ItemTypeInfo[] | undefined,
  loading: boolean,
): ItemTypeInfo[] {
  // Removing the scope while the next query loads moves the search input into a
  // different toolbar. Preserve only this project's type options across that gap.
  const [scope, setScope] = useState<{ project: string; types: ItemTypeInfo[] }>();
  useEffect(() => {
    if (propTypes) setScope({ project: projectKey, types: propTypes });
    else if (!loading) setScope(undefined);
  }, [propTypes, projectKey, loading]);
  if (propTypes !== undefined) return propTypes;
  if (loading && scope?.project === projectKey) return scope.types;
  return [];
}

/**
 * The frame both views of a project share: one `ListPage` with the project's head (name, key,
 * description, settings, new item), the board / list tabs with the search, the item type scope
 * and "mine".
 */
export function ProjectFrame(props: {
  projectKey: string;
  project: ProjectHeader | undefined;
  types: ItemTypeInfo[] | undefined;
  /** The type the view shows (null on the all-types category board). */
  activeType?: string | null | undefined;
  /** Items per type for the scope (the board's `typeCounts`). */
  typeCounts?: Record<string, number> | undefined;
  canEdit: boolean;
  notFound: boolean;
  loading: boolean;
  /** The view's query failed: an error state with a retry replaces the content. */
  failed?: { error: string | undefined; retry(): void } | undefined;
  children?: ReactNode;
}) {
  const t = useT();
  const navigate = useNavigate();
  const params = usePageParams();
  const [creating, setCreating] = useState(false);
  const view = params.view === "list" ? "list" : "board";
  const changeFilter = (filter: Record<string, string | null>) =>
    navigate({
      params: { ...filter, ...((view === "list" || params.page !== undefined) && { page: null }) },
      replace: true,
    });
  // The URL can lag behind a controlled input. Keep keystrokes synchronous until
  // the host finishes navigation, then use its value again (including Back).
  const [draft, setDraft] = useState("");
  const [searching, startSearch] = useTransition();
  const mine = params.mine === "1";
  const types = usePreservedProjectTypes(props.projectKey, props.types, props.loading);
  const activeType = props.activeType !== undefined ? props.activeType : filterText(params.type);

  if (props.notFound) {
    return (
      <ListPage
        header={{ title: props.projectKey, path: [{ label: t(COPY.projects), href: "?" }] }}
        empty={{ text: t(COPY.notFound), size: "page" }}
      />
    );
  }

  const actions = buildProjectActions(
    props.projectKey,
    props.project !== undefined,
    props.canEdit,
    t,
    () => setCreating(true),
  );
  const typeOptions = buildTypeOptions(types, props.typeCounts, t);

  return (
    <ListPage
      header={{
        title: props.project?.name ?? props.projectKey,
        count: props.projectKey,
        ...(props.project?.description && { description: props.project.description }),
        actions,
        tabs: [
          {
            id: "board",
            label: t(COPY.board),
            onSelect: () => navigate({ params: { view: null }, replace: true }),
          },
          {
            id: "list",
            label: t(COPY.list),
            onSelect: () => navigate({ params: { view: "list" }, replace: true }),
          },
        ],
        activeTab: view,
        search: {
          label: t(COPY.searchItems),
          value: searching ? draft : (filterText(params.q) ?? ""),
          onChange: (v) => {
            const q = filterText(v);
            setDraft(q ?? "");
            startSearch(() => changeFilter({ q: q ?? null }));
          },
        },
      }}
      loading={props.loading}
      {...(types.length > 0 && {
        scope: {
          label: t(COPY.itemType),
          value: activeType ?? ALL_TYPES,
          options: typeOptions,
          onChange: (v: string) => changeFilter({ type: v === ALL_TYPES ? null : v }),
        },
      })}
      filterCount={mine ? 1 : 0}
      filters={
        <FilterChip
          label={t(COPY.mine)}
          selected={mine}
          onSelect={() => changeFilter({ mine: mine ? null : "1" })}
        />
      }
    >
      {props.failed === undefined ? (
        props.children
      ) : (
        <EmptyState
          text={t(COPY.loadFailed)}
          {...(props.failed.error !== undefined && { hint: props.failed.error })}
          action={{ label: t(COPY.retry), variant: "default", onSelect: props.failed.retry }}
          size="page"
        />
      )}
      {props.project !== undefined && (
        <ItemForm
          open={creating}
          onOpenChange={setCreating}
          project={{ id: props.project.id, key: props.project.key }}
          types={types}
          {...(activeType !== undefined && activeType !== null && { defaultType: activeType })}
        />
      )}
    </ListPage>
  );
}

type Card = BoardCard & BoardCardShape;

function buildBoardColumns(
  columns: readonly {
    key: string;
    name: Parameters<ReturnType<typeof useT>>[0];
    locked: boolean;
  }[],
  cards: readonly Card[],
  t: ReturnType<typeof useT>,
) {
  return columns.map((c) => ({
    id: c.key,
    title: t(c.name),
    count: cards.filter((card) => card.columnId === c.key).length,
    locked: c.locked,
    ...(c.locked && { hint: t(COPY.gateHint) }),
  }));
}

/**
 * The project board: either all item types grouped by status category (`type` omitted) or one item
 * type's workflow as columns (gated columns are locked). Dragging resolves the target status in
 * the card's workflow and calls `item.move`.
 */
export function ProjectBoard({ project }: { project: string }) {
  const t = useT();
  const navigate = useNavigate();
  const act = useCollabAction();
  const { type, filter } = useProjectFilter();
  const q = useCollabQuery("project.board", {
    project,
    ...(type !== undefined && { type }),
    filter,
  });
  const data = q.data !== undefined && !isNotFound(q.data) ? q.data : undefined;
  const columns = data?.columns ?? [];
  const isCategoryBoard = data?.type === null;
  const typeNames = new Map((data?.types ?? []).map((ty) => [ty.key, t(ty.name)]));
  const cards: Card[] = (data?.cards ?? []).map((c) => ({
    ...c,
    columnId: cardColumnId(c, columns, isCategoryBoard),
  }));

  const onMove = async (cardId: string, to: string) => {
    const card = cards.find((c) => c.id === cardId);
    if (card === undefined || data === undefined || card.columnId === to) return;
    const targetStatus = resolveBoardDrop(card, to, data);
    if (targetStatus === null) return;
    const r = await act("item.move", { itemId: card.id, version: card.version, to: targetStatus });
    // A toast is a refusal or a gate request (the item stays): the card snaps back; the host shows
    // the toast and refetches what the action names.
    if (r.toast !== undefined) throw new Error(r.toast);
  };

  const canMove = (card: Card, to: string) =>
    data?.canEdit === true && card.columnId !== to && resolveBoardDrop(card, to, data) !== null;

  const onOpen = (cardId: string) => {
    const card = cards.find((c) => c.id === cardId);
    if (card !== undefined) navigate({ params: { item: card.key, project: null, view: null } });
  };

  return (
    <ProjectFrame
      projectKey={project}
      project={data?.project}
      types={data?.types}
      activeType={data?.type}
      typeCounts={data?.typeCounts}
      canEdit={data?.canEdit ?? false}
      notFound={q.data !== undefined && isNotFound(q.data)}
      loading={q.status === "loading"}
      failed={q.status === "error" ? { error: q.error, retry: q.refetch } : undefined}
    >
      {data?.truncated === true && (
        <Text variant="small" tone="muted">
          {t(COPY.truncated)}
        </Text>
      )}
      <Board<Card>
        loading={q.status === "loading"}
        columns={buildBoardColumns(columns, cards, t)}
        cards={cards}
        canMove={canMove}
        onMove={(cardId, to) => onMove(cardId, to)}
        onOpen={onOpen}
        empty={<Text tone="muted">{t(COPY.emptyBoard)}</Text>}
        renderCard={(card) => {
          const closed = card.statusCategory === "done" || card.statusCategory === "canceled";
          return (
            <CardBody
              card={card}
              typeName={typeNames.get(card.type) ?? card.type}
              showStatus={isCategoryBoard}
              overdue={isOverdue(card.dueDate, closed)}
            />
          );
        }}
      />
    </ProjectFrame>
  );
}

/** The seeded bug type (its badge is drawn in `fail`). */
const BUG_TYPE = "bug";

/**
 * A card's content (no buttons or links: the card is the button): key, type, optional status (on
 * the category board) and priority, the title, who works on it (the responsible person and the
 * agent), and either "awaiting you" (an open decision waits on the viewer) or the agent's run.
 */
function CardBody({
  card,
  typeName,
  showStatus,
  overdue,
}: {
  card: Card;
  typeName: string;
  showStatus: boolean;
  overdue: boolean;
}) {
  const t = useT();
  const people: AvatarStackItem[] = [
    ...(card.responsible !== null
      ? [{ kind: "person" as const, name: card.responsible.name, avatar: card.responsible.avatar }]
      : []),
    ...(card.agent !== null
      ? [{ kind: "agent" as const, name: card.agent.name, avatar: card.agent.avatar }]
      : []),
  ];
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={4} align="center" justify="between" wrap>
        <Text variant="small" tone="muted">
          {card.key}
        </Text>
        <Stack direction="row" gap={4} align="center" wrap>
          <Badge wrap tone={card.type === BUG_TYPE ? "fail" : "default"}>
            {typeName}
          </Badge>
          {showStatus && (
            <Badge
              wrap
              tone={
                card.statusCategory === "in_progress" || card.statusCategory === "review"
                  ? "accent"
                  : "default"
              }
            >
              {t(card.statusName)}
            </Badge>
          )}
          {card.priority !== 0 && (
            <Badge wrap tone={card.priority === 1 ? "warn" : "default"}>
              {t(PRIORITY_LABEL[card.priority] ?? COPY.none)}
            </Badge>
          )}
          {card.dueDate !== null &&
            (overdue ? (
              <Badge wrap tone="fail">{`${t(COPY.overdue)} ${card.dueDate}`}</Badge>
            ) : (
              <Text variant="small" tone="muted">
                {card.dueDate}
              </Text>
            ))}
        </Stack>
      </Stack>
      <Text pre>{card.title}</Text>
      {(people.length > 0 || card.awaitingMe) && (
        <Stack direction="row" gap={4} align="center" justify="between" wrap>
          <Stack direction="row" gap={8} align="center">
            {people.length > 0 && <AvatarStack items={people} />}
            {card.agent !== null && (
              <Text variant="small" tone="muted" pre>
                {card.agent.name}
              </Text>
            )}
          </Stack>
          <CardActivityStatus awaitingMe={card.awaitingMe} running={card.running} />
        </Stack>
      )}
    </Stack>
  );
}

function CardActivityStatus({ awaitingMe, running }: { awaitingMe: boolean; running: boolean }) {
  const t = useT();
  if (awaitingMe) {
    return (
      <Text variant="small" tone="warn" icon="hand">
        {t(COPY.awaitingYou)}
      </Text>
    );
  }
  if (running) return <StatusMark status="running" label={t(COPY.running)} />;
  return null;
}
