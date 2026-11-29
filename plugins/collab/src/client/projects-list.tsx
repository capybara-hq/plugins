import {
  type AvatarStackItem,
  Button,
  CardGrid,
  Dialog,
  Disclosure,
  EmptyState,
  Field,
  Input,
  ListPage,
  type MenuItem,
  ObjectCard,
  Stack,
  Text,
  Textarea,
  useNavigate,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import type { ProjectRow } from "../page/contract.js";
import { COPY, type Copy, ROLE_LABEL } from "./i18n.js";
import {
  errorText,
  fill,
  pageHref,
  TruncatedNote,
  useCollabAction,
  useCollabQuery,
  useT,
} from "./shared.js";

const KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;

/**
 * The projects the viewer is a member of (no page params): one card each, newest activity first;
 * archived projects in a closed section after the grid.
 */
export function ProjectsList() {
  const t = useT();
  const navigate = useNavigate();
  const q = useCollabQuery("projects.list", {});
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const data = q.data;
  const needle = search.trim().toLowerCase();
  const rows = (data?.projects ?? [])
    .filter(
      (r) =>
        needle === "" ||
        r.name.toLowerCase().includes(needle) ||
        r.key.toLowerCase().includes(needle) ||
        r.description.toLowerCase().includes(needle),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const active = rows.filter((r) => !r.archived);
  const archived = rows.filter((r) => r.archived);
  const canCreate = data?.canCreate === true;

  return (
    <ListPage
      header={{
        title: t(COPY.projects),
        ...(data !== undefined && { count: data.projects.filter((r) => !r.archived).length }),
        actions: canCreate
          ? [
              {
                label: t(COPY.newProject),
                icon: "plus",
                variant: "primary",
                onSelect: () => setCreating(true),
              },
            ]
          : [],
        search: { label: t(COPY.searchProjects), value: search, onChange: setSearch },
      }}
      listLabel={t(COPY.projectsLabel)}
    >
      {q.status === "error" ? (
        <EmptyState
          text={t(COPY.loadFailed)}
          {...(q.error !== undefined && { hint: q.error })}
          action={{ label: t(COPY.retry), variant: "default", onSelect: q.refetch }}
          size="page"
        />
      ) : (
        <Stack gap={24}>
          <TruncatedNote truncated={data?.truncated} />
          <CardGrid
            label={t(COPY.projectsLabel)}
            loading={q.status === "loading"}
            // CardGrid draws `empty` instead of its children whenever it is given: only with no cards
            {...(active.length === 0 && {
              empty:
                needle !== ""
                  ? { text: t(COPY.noMatches), size: "page" as const }
                  : {
                      text: t(COPY.noProjects),
                      hint: t(COPY.noProjectsHint),
                      size: "page" as const,
                      ...(canCreate && {
                        action: {
                          label: t(COPY.newProject),
                          icon: "plus" as const,
                          variant: "primary" as const,
                          onSelect: () => setCreating(true),
                        },
                      }),
                    },
            })}
          >
            {active.length === 0 ? null : active.map((r) => <ProjectCard key={r.id} project={r} />)}
          </CardGrid>
          {archived.length > 0 && (
            <Disclosure
              summary={
                <Text tone="muted">{fill(t(COPY.archivedCount), { n: archived.length })}</Text>
              }
            >
              <CardGrid label={t(COPY.archivedProjects)}>
                {archived.map((r) => (
                  <ProjectCard key={r.id} project={r} />
                ))}
              </CardGrid>
            </Disclosure>
          )}
        </Stack>
      )}
      <ProjectCreateDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(key) => navigate({ params: { project: key } })}
      />
    </ListPage>
  );
}

/**
 * The card's meta line: the open items per type (zero counts left out); progress and members say
 * the rest.
 */
function projectMeta(p: ProjectRow, t: (c: Copy) => string): string | string[] {
  if (p.progress.total === 0 && p.openItems === 0) return t(COPY.noItemsYet);
  const counts = p.openByType.filter((x) => x.count > 0).map((x) => `${t(x.name)} ${x.count}`);
  return counts.length > 0 ? counts : t(COPY.allDone);
}

/** One project as a card: key mark, name, role and what waits on the viewer, progress, members. */
function ProjectCard({ project: p }: { project: ProjectRow }) {
  const t = useT();
  const navigate = useNavigate();
  const act = useCollabAction();
  const [busy, setBusy] = useState(false);
  const setArchived = async (archived: boolean) => {
    setBusy(true);
    try {
      await act("settings.save", { projectId: p.id, archived });
    } finally {
      setBusy(false);
    }
  };
  const members: AvatarStackItem[] = p.members.map((m) => ({
    kind: m.kind,
    name: m.name,
    avatar: m.avatar,
  }));
  const menu: MenuItem[] = [
    {
      label: t(COPY.settings),
      onSelect: () => navigate({ params: { project: p.key, settings: "1" } }),
    },
  ];
  // Archiving is the owner's (the settings save refuses anyone else).
  if (p.role === "owner") {
    menu.push(
      p.archived
        ? { label: t(COPY.restore), onSelect: () => void setArchived(false) }
        : { label: t(COPY.archive), onSelect: () => void setArchived(true) },
    );
  }
  return (
    <ObjectCard
      avatar={{ text: p.key }}
      title={p.name}
      href={pageHref({ project: p.key })}
      chips={[
        { label: t(ROLE_LABEL[p.role]) },
        ...(p.awaitingMe > 0
          ? [{ label: fill(t(COPY.awaitingMeCount), { n: p.awaitingMe }), tone: "warn" as const }]
          : []),
        ...(p.overdueItems > 0
          ? [{ label: fill(t(COPY.overdueCount), { n: p.overdueItems }), tone: "warn" as const }]
          : []),
      ]}
      {...(p.description !== "" && { description: p.description })}
      {...(p.archived && { state: { label: t(COPY.archived), tone: "muted" as const } })}
      progress={p.progress}
      members={members}
      meta={projectMeta(p, t)}
      menu={menu}
      busy={busy}
      oneButton
    />
  );
}

function ProjectCreateDialog(props: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreated(key: string): void;
}) {
  const t = useT();
  const act = useCollabAction();
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyOk = KEY_RE.test(key);
  const valid = keyOk && name.trim() !== "";

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await act("project.create", {
        key,
        name: name.trim(),
        ...(description.trim() !== "" && { description: description.trim() }),
      });
      // a refusal is the host's toast; the dialog stays for a fix
      if (r.toast === undefined) {
        props.onOpenChange(false);
        props.onCreated(key);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t(COPY.newProject)}
      size={480}
      footer={
        <>
          <Button onClick={() => props.onOpenChange(false)}>{t(COPY.cancel)}</Button>
          <Button variant="primary" disabled={!valid} loading={busy} onClick={() => void submit()}>
            {t(COPY.create)}
          </Button>
        </>
      }
    >
      <Field label={t(COPY.projectKey)} required help={t(COPY.projectKeyHelp)}>
        <Input
          aria-label={t(COPY.projectKey)}
          value={key}
          maxLength={10}
          invalid={key !== "" && !keyOk}
          onChange={(e) => setKey(e.target.value.toUpperCase())}
        />
      </Field>
      <Field label={t(COPY.projectName)} required>
        <Input
          aria-label={t(COPY.projectName)}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label={t(COPY.description)} optional>
        <Textarea
          aria-label={t(COPY.description)}
          value={description}
          rows={3}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      {error !== null && (
        <Text variant="small" tone="fail">
          {error}
        </Text>
      )}
    </Dialog>
  );
}
