import {
  Badge,
  CellTitle,
  DataTable,
  PersonName,
  Stack,
  Text,
  useNavigate,
  usePageParams,
} from "@capybara-hq/plugin-client";
import { useEffect } from "react";
import type { ItemFilter, ItemRow, ItemSortField } from "../page/contract.js";
import { ProjectFrame } from "./board.js";
import { COPY, PRIORITY_LABEL } from "./i18n.js";
import {
  AGENT_STATE_LABEL,
  AgentName,
  avatarUrl,
  isNotFound,
  isOverdue,
  PAGE_ID,
  TruncatedNote,
  useCollabQuery,
  useT,
} from "./shared.js";

const PAGE_SIZE = 50;
const SORTABLE: ItemSortField[] = ["key", "title", "status", "priority", "due", "updated"];

function pageNumber(raw: string | undefined) {
  const page = Number(raw);
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger((page - 1) * PAGE_SIZE) ? page : 1;
}

/**
 * The list view of a project: every item (all types unless one is chosen), paged and sortable,
 * in the project page's frame.
 */
export function ItemsTable(props: {
  project: string;
  type: string | undefined;
  filter: ItemFilter;
}) {
  const t = useT();
  const navigate = useNavigate();
  const params = usePageParams();
  const page = pageNumber(params.page);
  const key = SORTABLE.find((field) => field === params.sort);
  const sort =
    key !== undefined && (params.dir === "asc" || params.dir === "desc")
      ? ({ field: key, dir: params.dir } as const)
      : ({ field: "updated", dir: "desc" } as const);
  const q = useCollabQuery("project.items", {
    project: props.project,
    page,
    pageSize: PAGE_SIZE,
    sort,
    filter: { ...props.filter, ...(props.type !== undefined && { type: props.type }) },
  });
  const data = q.data !== undefined && !isNotFound(q.data) ? q.data : undefined;

  // A bookmarked type can disappear, and a previously valid page can empty after a write.
  // Correct that entry in place so Back never loops through the stale URL.
  useEffect(() => {
    if (q.status !== "ready" || !data) return;
    const unknownType = props.type !== undefined && !data.types.some((t) => t.key === props.type);
    if (unknownType || (page > 1 && (page - 1) * PAGE_SIZE >= data.total)) {
      navigate({ params: { page: null, ...(unknownType && { type: null }) }, replace: true });
    }
  }, [data, q.status, props.type, page, navigate]);

  return (
    <ProjectFrame
      projectKey={props.project}
      project={data?.project}
      types={data?.types}
      canEdit={data?.canEdit ?? false}
      notFound={q.data !== undefined && isNotFound(q.data)}
      loading={q.status === "loading"}
    >
      <TruncatedNote truncated={data?.truncated} />
      <DataTable<ItemRow>
        label={t(COPY.itemsTable)}
        state={q.status === "error" ? "error" : q.status === "loading" ? "loading" : "ready"}
        error={{ code: q.error ?? "ui.query_failed", onRetry: q.refetch }}
        rows={data?.rows ?? []}
        rowKey={(r) => r.id}
        onOpen={(r) => navigate({ page: { id: PAGE_ID, params: { item: r.key } } })}
        empty={{ title: t(COPY.emptyBoard) }}
        sort={{
          key: sort.field,
          dir: sort.dir,
          onChange: (key, dir) =>
            navigate({ params: { sort: key, dir, page: null }, replace: true }),
        }}
        {...(data !== undefined && {
          pagination: {
            page: data.page,
            pageSize: data.pageSize,
            total: data.total,
            onPage: (p) => navigate({ params: { page: p === 1 ? null : String(p) } }),
          },
        })}
        columns={[
          {
            key: "key",
            header: t(COPY.key),
            sortable: true,
            fit: true,
            compact: "meta",
            cell: (r) => <Text variant="small">{r.key}</Text>,
          },
          {
            key: "title",
            header: t(COPY.title),
            sortable: true,
            compact: "title",
            cell: (r) => (
              <CellTitle
                title={r.title}
                {...(r.labels.length > 0 && { description: r.labels.join(", ") })}
              />
            ),
          },
          {
            key: "status",
            header: t(COPY.status),
            sortable: true,
            compact: "subtitle",
            cell: (r) => (
              <Badge
                tone={
                  r.statusCategory === "in_progress" || r.statusCategory === "review"
                    ? "accent"
                    : "default"
                }
              >
                {t(r.statusName)}
              </Badge>
            ),
          },
          {
            key: "responsible",
            header: t(COPY.responsible),
            compact: "hidden",
            cell: (r) =>
              r.responsible === null ? (
                <Text tone="faint">{t(COPY.none)}</Text>
              ) : (
                <PersonName
                  name={r.responsible.name}
                  avatarUrl={avatarUrl(r.responsible.avatar)}
                  size={16}
                />
              ),
          },
          {
            key: "agent",
            header: t(COPY.agent),
            compact: "hidden",
            cell: (r) =>
              r.agent === null ? (
                <Text tone="faint">{t(COPY.none)}</Text>
              ) : (
                <AgentName
                  agent={r.agent}
                  {...(r.agentState !== null && { secondary: t(AGENT_STATE_LABEL[r.agentState]) })}
                />
              ),
          },
          {
            key: "priority",
            header: t(COPY.priority),
            sortable: true,
            compact: "hidden",
            cell: (r) => t(PRIORITY_LABEL[r.priority] ?? COPY.none),
          },
          {
            key: "due",
            header: t(COPY.dueDate),
            sortable: true,
            compact: "hidden",
            cell: (r) => {
              if (r.dueDate === null) return <Text tone="faint">{t(COPY.none)}</Text>;
              const closed = r.statusCategory === "done" || r.statusCategory === "canceled";
              return isOverdue(r.dueDate, closed) ? (
                <Stack direction="row" gap={4} align="center">
                  <Text variant="small" tone="fail">
                    {r.dueDate}
                  </Text>
                  <Badge tone="fail">{t(COPY.overdue)}</Badge>
                </Stack>
              ) : (
                r.dueDate
              );
            },
          },
          {
            key: "updated",
            header: t(COPY.updated),
            sortable: true,
            align: "right",
            tone: "muted",
            compact: "trailing",
            cell: (r) => new Date(r.updatedAt).toLocaleDateString(),
          },
        ]}
      />
    </ProjectFrame>
  );
}
