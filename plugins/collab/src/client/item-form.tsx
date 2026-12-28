import {
  Button,
  Dialog,
  Field,
  Input,
  Markdown,
  PrincipalPicker,
  Segmented,
  Select,
  Stack,
  Tabs,
  Text,
  Textarea,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import type { AgentRef, ItemDetail, ItemTypeInfo, PersonRef, Priority } from "../page/contract.js";
import { COPY, PRIORITY_LABEL } from "./i18n.js";
import {
  agentOption,
  errorText,
  isNotFound,
  parseLabels,
  personOption,
  useCollabAction,
  useCollabQuery,
  useT,
} from "./shared.js";

export interface ItemFormProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  project: { id: string; key: string };
  /** Create: the types to choose from and the preselected one. */
  types: ItemTypeInfo[];
  defaultType?: string;
  /** Edit: the item as `item.detail` gave it. */
  item?: ItemDetail;
  /** Create: the parent of a new child item. */
  parentId?: string;
  /** Called after a successful save. */
  onSaved?(): void;
}

/** Order of the priority control: none, then urgent to low. */
const PRIORITIES: Priority[] = [0, 1, 2, 3, 4];

/**
 * The item dialog: title, Markdown description with a preview, the responsible person, the
 * executing agent (only agents the chosen person may use), priority and labels. Creating calls
 * `item.create`; editing calls one `item.update` (fields, and the assignment when it changed),
 * or `item.assign` when only the assignment changed.
 */
export function ItemForm(props: ItemFormProps) {
  // a fresh form per opening: the fields start from the item (or empty) each time
  return props.open ? <ItemFormDialog {...props} /> : null;
}

interface ItemFormValues {
  type: string;
  title: string;
  description: string;
  responsible: PersonRef | null;
  agent: AgentRef | null;
  priority: Priority;
  dueDate: string;
  labels: string;
}

async function createItem(
  act: ReturnType<typeof useCollabAction>,
  projectId: string,
  parentId: string | undefined,
  values: ItemFormValues,
): Promise<boolean> {
  const { type, title, description, responsible, agent, priority, dueDate, labels } = values;
  const r = await act("item.create", {
    projectId,
    type,
    title: title.trim(),
    ...(description.trim() !== "" && { description }),
    ...(parentId !== undefined && { parentId }),
    ...(responsible !== null && { responsibleAccountId: responsible.id }),
    ...(responsible !== null && agent !== null && { agentId: agent.id }),
    priority,
    ...(dueDate !== "" && { dueDate }),
    labels: parseLabels(labels),
  });
  return r.toast === undefined;
}

async function updateItem(
  act: ReturnType<typeof useCollabAction>,
  current: ItemDetail,
  values: ItemFormValues,
): Promise<boolean> {
  const { title, description, responsible, agent, priority, dueDate, labels } = values;
  const nextLabels = parseLabels(labels);
  const nextDueDate = dueDate === "" ? null : dueDate;
  const fieldsChanged =
    title.trim() !== current.title ||
    description !== current.description ||
    priority !== current.priority ||
    nextDueDate !== current.dueDate ||
    nextLabels.join("\n") !== current.labels.join("\n");
  const assignChanged =
    responsible !== null &&
    (responsible.id !== current.responsible?.id ||
      (agent?.id ?? null) !== (current.agent?.id ?? null));
  if (!fieldsChanged && !assignChanged) return true;
  // only the assignment changed: item.assign; otherwise one item.update carries the fields and,
  // when it changed, the assignment (the server assigns at the version its update produced)
  const r =
    !fieldsChanged && responsible !== null
      ? await act("item.assign", {
          itemId: current.id,
          version: current.version,
          responsibleAccountId: responsible.id,
          agentId: agent?.id ?? null,
        })
      : await act("item.update", {
          itemId: current.id,
          version: current.version,
          title: title.trim(),
          description,
          priority,
          dueDate: nextDueDate,
          labels: nextLabels,
          ...(assignChanged &&
            responsible !== null && {
              responsibleAccountId: responsible.id,
              agentId: agent?.id ?? null,
            }),
        });
  return r.toast === undefined;
}

function DescriptionField(props: {
  value: string;
  mode: "write" | "preview";
  onMode(mode: "write" | "preview"): void;
  onChange(value: string): void;
}) {
  const t = useT();
  return (
    <Stack gap={8}>
      <Tabs
        label={t(COPY.descriptionTabs)}
        look="segmented-compact"
        value={props.mode}
        onChange={(id) => props.onMode(id === "preview" ? "preview" : "write")}
        items={[
          { id: "write", label: t(COPY.write) },
          { id: "preview", label: t(COPY.preview) },
        ]}
      />
      <DescriptionBody mode={props.mode} value={props.value} onChange={props.onChange} />
    </Stack>
  );
}

function DescriptionBody(props: {
  mode: "write" | "preview";
  value: string;
  onChange(value: string): void;
}) {
  const t = useT();
  if (props.mode === "write") {
    return (
      <Textarea
        aria-label={t(COPY.description)}
        value={props.value}
        rows={8}
        onChange={(e) => props.onChange(e.target.value)}
      />
    );
  }
  if (props.value.trim() === "") {
    return <Text tone="muted">{t(COPY.nothingToPreview)}</Text>;
  }
  return <Markdown text={props.value} />;
}

function AgentSection(props: {
  projectKey: string;
  responsible: PersonRef | null;
  agent: AgentRef | null;
  onChange(agent: AgentRef | null): void;
}) {
  const t = useT();
  if (props.responsible === null) {
    return (
      <Field label={t(COPY.agent)} help={t(COPY.pickResponsibleFirst)}>
        <PrincipalPicker
          aria-label={t(COPY.agent)}
          options={[]}
          value={[]}
          onChange={() => {}}
          disabled
        />
      </Field>
    );
  }
  return (
    <AgentPicker
      projectKey={props.projectKey}
      accountId={props.responsible.id}
      value={props.agent}
      onChange={props.onChange}
    />
  );
}

function DueDateField(props: { value: string; onChange(value: string): void }) {
  const t = useT();
  return (
    <Field
      label={t(COPY.dueDate)}
      optional
      action={
        props.value === "" ? null : (
          <Button variant="ghost" onClick={() => props.onChange("")}>
            {t(COPY.clearDueDate)}
          </Button>
        )
      }
    >
      <Input
        type="date"
        aria-label={t(COPY.dueDate)}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
    </Field>
  );
}

function ItemFormDialog(props: ItemFormProps) {
  const t = useT();
  const act = useCollabAction();
  const { item } = props;
  const [type, setType] = useState(props.defaultType ?? props.types[0]?.key ?? "");
  const [title, setTitle] = useState(item?.title ?? "");
  const [description, setDescription] = useState(item?.description ?? "");
  const [mode, setMode] = useState<"write" | "preview">("write");
  const [responsible, setResponsible] = useState<PersonRef | null>(item?.responsible ?? null);
  const [agent, setAgent] = useState<AgentRef | null>(item?.agent ?? null);
  const [priority, setPriority] = useState<Priority>(item?.priority ?? 3);
  const [dueDate, setDueDate] = useState(item?.dueDate ?? "");
  const [labels, setLabels] = useState((item?.labels ?? []).join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const titleOk = title.trim() !== "";

  const save = async () => {
    setTouched(true);
    if (!titleOk) return;
    setBusy(true);
    setError(null);
    const values: ItemFormValues = {
      type,
      title,
      description,
      responsible,
      agent,
      priority,
      dueDate,
      labels,
    };
    try {
      const done =
        item === undefined
          ? await createItem(act, props.project.id, props.parentId, values)
          : await updateItem(act, item, values);
      if (done) {
        props.onOpenChange(false);
        props.onSaved?.();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={props.onOpenChange}
      title={t(item === undefined ? COPY.newItem : COPY.editItem)}
      size={640}
      footer={
        <>
          <Button onClick={() => props.onOpenChange(false)}>{t(COPY.cancel)}</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            {t(item === undefined ? COPY.create : COPY.save)}
          </Button>
        </>
      }
    >
      <Stack gap={16}>
        {item === undefined && props.types.length > 1 && (
          <Field label={t(COPY.type)}>
            <Select
              aria-label={t(COPY.type)}
              value={type}
              options={props.types.map((ty) => ({ value: ty.key, label: t(ty.name) }))}
              onChange={(e) => setType(e.target.value)}
            />
          </Field>
        )}
        <Field
          label={t(COPY.title)}
          required
          {...(touched && !titleOk && { error: t(COPY.titleRequired) })}
        >
          <Input
            aria-label={t(COPY.title)}
            value={title}
            autoFocus
            invalid={touched && !titleOk}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <DescriptionField
          value={description}
          mode={mode}
          onMode={setMode}
          onChange={setDescription}
        />
        <ResponsiblePicker
          projectKey={props.project.key}
          value={responsible}
          onChange={(p) => {
            setResponsible(p);
            // an agent belongs to its person: a new person starts without one
            if (p?.id !== responsible?.id) setAgent(null);
          }}
        />
        <AgentSection
          projectKey={props.project.key}
          responsible={responsible}
          agent={agent}
          onChange={setAgent}
        />
        <Field label={t(COPY.priority)}>
          <Segmented
            label={t(COPY.priority)}
            value={String(priority)}
            options={PRIORITIES.map((p) => ({
              value: String(p),
              label: t(PRIORITY_LABEL[p] ?? COPY.none),
            }))}
            onChange={(v) => setPriority(Number(v) as Priority)}
          />
        </Field>
        <DueDateField value={dueDate} onChange={setDueDate} />
        <Field label={t(COPY.labels)} optional help={t(COPY.labelsHelp)}>
          <Input
            aria-label={t(COPY.labels)}
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </Field>
        {error !== null && (
          <Text variant="small" tone="fail">
            {error}
          </Text>
        )}
      </Stack>
    </Dialog>
  );
}

/** The project's owners and members, searched as the person types. */
function ResponsiblePicker(props: {
  projectKey: string;
  value: PersonRef | null;
  onChange(p: PersonRef | null): void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const q = useCollabQuery(
    "people.search",
    { query, project: props.projectKey },
    { staleMs: 30_000 },
  );
  const people = q.data !== undefined && !isNotFound(q.data) ? q.data.people : [];
  // keep the chosen person among the options while a search leaves them out
  const options =
    props.value !== null && !people.some((p) => p.id === props.value?.id)
      ? [props.value, ...people]
      : people;
  return (
    <Field label={t(COPY.responsible)}>
      <PrincipalPicker
        aria-label={t(COPY.responsible)}
        placeholder={t(COPY.pickResponsible)}
        options={options.map(personOption)}
        value={props.value === null ? [] : [props.value.id]}
        loading={q.status === "loading"}
        onSearch={setQuery}
        onChange={(ids) => props.onChange(options.find((p) => p.id === ids[0]) ?? null)}
      />
    </Field>
  );
}

/** The agents the chosen responsible person may use (`agents.usable`), plus "no agent". */
function AgentPicker(props: {
  projectKey: string;
  accountId: string;
  value: AgentRef | null;
  onChange(a: AgentRef | null): void;
}) {
  const t = useT();
  const q = useCollabQuery(
    "agents.usable",
    { project: props.projectKey, accountId: props.accountId },
    { staleMs: 30_000 },
  );
  const agents = q.data !== undefined && !isNotFound(q.data) ? q.data.agents : [];
  return (
    <Field
      label={t(COPY.agent)}
      optional
      action={
        props.value === null ? null : (
          <Button variant="ghost" onClick={() => props.onChange(null)}>
            {t(COPY.noAgent)}
          </Button>
        )
      }
    >
      <PrincipalPicker
        aria-label={t(COPY.agent)}
        placeholder={t(COPY.pickAgent)}
        options={agents.map(agentOption)}
        value={props.value === null ? [] : [props.value.id]}
        loading={q.status === "loading"}
        onChange={(ids) => props.onChange(agents.find((a) => a.id === ids[0]) ?? null)}
      />
    </Field>
  );
}
