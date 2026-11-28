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
import { type ReactNode, useState } from "react";
import type {
  BoardCard,
  BoardColumn,
  ItemFilter,
  ItemTypeInfo,
  ProjectHeader,
} from "../page/contract.js";
import { COPY, PRIORITY_LABEL } from "./i18n.js";
import { ItemForm } from "./item-form.js";
import { isNotFound, pageHref, useCollabAction, useCollabQuery, useT } from "./shared.js";

/** The value of the type scope that shows every type (the list only; the board shows one). */
const ALL_TYPES = "";

/** The filters a project page reads from its params (`type`, `mine=1`, `q`). */
export function useProjectFilter(): { type: string | undefined; filter: ItemFilter } {
  const params = usePageParams();
  return {
    type: params.type,
    filter: {
      ...(params.mine === "1" && { responsible: "me" }),
      ...(params.q !== undefined && params.q !== "" && { q: params.q }),
    },
  };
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
  /** The type the view shows (the board always shows one). */
  activeType?: string | undefined;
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
  const mine = params.mine === "1";
  const types = props.types ?? [];
  const activeType = props.activeType ?? params.type;

  if (props.notFound) {
    return (
      <ListPage
        header={{ title: props.projectKey, path: [{ label: t(COPY.projects), href: "?" }] }}
        empty={{ text: t(COPY.notFound), size: "page" }}
      />
    );
  }

  const actions: PageAction[] = [
    {
      label: t(COPY.settings),
      variant: "default",
      href: pageHref({ project: props.projectKey, settings: "1" }),
    },
  ];
  if (props.canEdit && props.project !== undefined) {
    actions.push({
      label: t(COPY.newItem),
      icon: "plus",
      variant: "primary",
      onSelect: () => setCreating(true),
    });
  }
  const counts = props.typeCounts;
  const typeOptions = types.map((ty) => ({
    value: ty.key,
    label: t(ty.name),
    ...(counts !== undefined && { count: counts[ty.key] ?? 0 }),
  }));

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
          value: params.q ?? "",
          onChange: (v) => navigate({ params: { q: v === "" ? null : v }, replace: true }),
        },
      }}
      loading={props.loading}
      {...(types.length > 0 && {
        scope: {
          label: t(COPY.itemType),
          // The list may show every type; the board shows one at a time.
          value: view === "list" ? (params.type ?? ALL_TYPES) : (activeType ?? ALL_TYPES),
          options:
            view === "list"
              ? [{ value: ALL_TYPES, label: t(COPY.allTypes) }, ...typeOptions]
              : typeOptions,
          onChange: (v: string) =>
            navigate({ params: { type: v === ALL_TYPES ? null : v }, replace: true }),
        },
      })}
      filterCount={mine ? 1 : 0}
      filters={
        <FilterChip
          label={t(COPY.mine)}
          selected={mine}
          onSelect={() => navigate({ params: { mine: mine ? null : "1" }, replace: true })}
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
          {...(activeType !== undefined && { defaultType: activeType })}
        />
      )}
    </ListPage>
  );
}

type Card = BoardCard & BoardCardShape;

/**
 * The board of one item type: a column per status of its workflow (a gated column is locked: a
 * drop there asks its confirmer), a card per item; dragging calls `item.move`.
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
  const byKey = new Map<string, BoardColumn>(columns.map((c) => [c.key, c]));
  const typeNames = new Map((data?.types ?? []).map((ty) => [ty.key, t(ty.name)]));
  const cards: Card[] = (data?.cards ?? []).map((c) => ({ ...c, columnId: c.statusKey }));

  const onMove = async (cardId: string, to: string) => {
    const card = cards.find((c) => c.id === cardId);
    if (card === undefined || card.statusKey === to) return;
    const r = await act("item.move", { itemId: card.id, version: card.version, to });
    // A toast is a refusal or a gate request (the item stays): the card snaps back; the host shows
    // the toast and refetches what the action names.
    if (r.toast !== undefined) throw new Error(r.toast);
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
        columns={columns.map((c) => ({
          id: c.key,
          title: t(c.name),
          count: cards.filter((card) => card.statusKey === c.key).length,
          locked: c.locked,
          ...(c.locked && { hint: t(COPY.gateHint) }),
        }))}
        cards={cards}
        canMove={(card, to) => {
          if (data?.canEdit !== true) return false;
          const next = byKey.get(card.statusKey)?.next ?? [];
          return next.length === 0 || next.includes(to);
        }}
        onMove={(cardId, to) => onMove(cardId, to)}
        onOpen={(cardId) => {
          const card = cards.find((c) => c.id === cardId);
          if (card !== undefined)
            navigate({ params: { item: card.key, project: null, view: null } });
        }}
        empty={<Text tone="muted">{t(COPY.emptyBoard)}</Text>}
        renderCard={(card) => (
          <CardBody card={card} typeName={typeNames.get(card.type) ?? card.type} />
        )}
      />
    </ProjectFrame>
  );
}

/** The seeded bug type (its badge is drawn in `fail`). */
const BUG_TYPE = "bug";

/**
 * A card's content (no buttons or links: the card is the button): key, type and priority, the
 * title, who works on it (the responsible person and the agent), and either "awaiting you" (an
 * open decision waits on the viewer) or the agent's run.
 */
function CardBody({ card, typeName }: { card: Card; typeName: string }) {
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
      <Stack direction="row" gap={8} align="center" justify="between">
        <Text variant="small" tone="muted">
          {card.key}
        </Text>
        <Stack direction="row" gap={4} align="center">
          <Badge tone={card.type === BUG_TYPE ? "fail" : "default"}>{typeName}</Badge>
          {card.priority !== 0 && (
            <Badge tone={card.priority === 1 ? "warn" : "default"}>
              {t(PRIORITY_LABEL[card.priority] ?? COPY.none)}
            </Badge>
          )}
        </Stack>
      </Stack>
      <Text>{card.title}</Text>
      {(people.length > 0 || card.awaitingMe) && (
        <Stack direction="row" gap={8} align="center" justify="between">
          <Stack direction="row" gap={8} align="center">
            {people.length > 0 && <AvatarStack items={people} />}
            {card.agent !== null && (
              <Text variant="small" tone="muted" truncate>
                {card.agent.name}
              </Text>
            )}
          </Stack>
          {card.awaitingMe ? (
            <Text variant="small" tone="warn" icon="hand">
              {t(COPY.awaitingYou)}
            </Text>
          ) : card.running ? (
            <StatusMark status="running" label={t(COPY.running)} />
          ) : null}
        </Stack>
      )}
    </Stack>
  );
}
