import {
  Badge,
  Button,
  Icon,
  KeyValue,
  Spinner,
  Stack,
  Text,
  useLocale,
} from "@capybara-hq/plugin-client";
import { type FormEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import type { MemoryDetail } from "../../page.js";
import {
  bytesOf,
  COPY,
  type Copy,
  DELETE_CONFIRM,
  dateTime,
  type Locale,
  relative,
  TYPE_LABEL,
  times,
} from "../i18n.js";
import { BODY_MAX, DESC_MAX, utf8Bytes } from "./data.js";
import { TypeDot } from "./primitives.js";

export interface DetailPanelProps {
  panelRef: RefObject<HTMLElement | null>;
  detail: MemoryDetail | null;
  editable: boolean;
  canDelete: boolean;
  locale: Locale;
  onClose(): void;
  onOpen(id: string): void;
  onSave(id: string, description: string, body: string): Promise<boolean>;
  onDelete(id: string): Promise<void>;
}

function DetailEditForm(props: {
  detailId: string;
  description: string;
  body: string;
  pending: boolean;
  onDescriptionChange(v: string): void;
  onBodyChange(v: string): void;
  onCancel(): void;
  onSubmit(): void;
}) {
  const { t } = useLocale();
  const bodyBytes = utf8Bytes(props.body);
  const invalid =
    props.description.trim() === "" ||
    props.description.length > DESC_MAX ||
    /[\r\n]/.test(props.description) ||
    bodyBytes > BODY_MAX;

  return (
    <form
      className="cx-memory-edit"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (invalid) return;
        props.onSubmit();
      }}
    >
      <label className="cx-memory-field" data-block="true">
        <span className="cx-memory-field-label">{t(COPY.description)}</span>
        <input
          className="cx-memory-input"
          value={props.description}
          maxLength={DESC_MAX}
          onChange={(e) => props.onDescriptionChange(e.target.value)}
        />
      </label>
      <label className="cx-memory-field" data-block="true">
        <span className="cx-memory-field-label">{t(COPY.body)}</span>
        <textarea
          className="cx-memory-textarea"
          value={props.body}
          rows={12}
          onChange={(e) => props.onBodyChange(e.target.value)}
        />
        <span className="cx-memory-field-note" data-over={bodyBytes > BODY_MAX}>
          {t(bytesOf(bodyBytes, BODY_MAX))}
        </span>
      </label>
      <Stack direction="row" gap={8} justify="end">
        <Button onClick={props.onCancel}>{t(COPY.cancel)}</Button>
        <Button type="submit" variant="primary" loading={props.pending} disabled={invalid}>
          {t(COPY.save)}
        </Button>
      </Stack>
    </form>
  );
}

function DetailLinks(props: { links: MemoryDetail["links"]; onOpen(id: string): void }) {
  const { t } = useLocale();
  if (props.links.length === 0) return null;
  return (
    <div className="cx-memory-links">
      <Text variant="small" tone="muted">
        {t(COPY.links)}
      </Text>
      {props.links.map((l) =>
        l.targetId !== null ? (
          <button
            type="button"
            key={l.path}
            className="cx-memory-link"
            onClick={() => props.onOpen(l.targetId as string)}
          >
            [[{l.path}]]
          </button>
        ) : (
          <span key={l.path} className="cx-memory-link" data-dangling="true">
            [[{l.path}]] · {t(COPY.dangling)}
          </span>
        ),
      )}
    </div>
  );
}

function buildDetailRows(
  detail: MemoryDetail,
  editable: boolean,
  locale: Locale,
  t: (copy: Copy) => string,
): { k: ReactNode; v: ReactNode }[] {
  const rows: { k: ReactNode; v: ReactNode }[] = [
    { k: t(COPY.recalled), v: t(times(detail.recalls)) },
    { k: t(COPY.lastRecalled), v: relative(detail.lastRecalledAt, locale) },
    { k: t(COPY.created), v: dateTime(detail.createdAt, locale) },
    { k: t(COPY.updated), v: dateTime(detail.updatedAt, locale) },
  ];
  if (detail.createdIn !== null) {
    rows.push({
      k: t(COPY.createdIn),
      v: editable ? (
        <a className="cx-memory-anchor" href={`/chat/${encodeURIComponent(detail.createdIn)}`}>
          {t(COPY.openConversation)}
        </a>
      ) : (
        detail.createdIn
      ),
    });
  }
  return rows.map(({ k, v }) => ({
    k: <span className="cx-memory-fact">{k}</span>,
    v: <span className="cx-memory-fact">{v}</span>,
  }));
}

function DetailActions(props: {
  mode: "view" | "confirm";
  editable: boolean;
  canDelete: boolean;
  pending: boolean;
  onStartEdit(): void;
  onStartDelete(): void;
  onCancelDelete(): void;
  onConfirmDelete(): void;
}) {
  const { t } = useLocale();
  if (props.mode === "confirm") {
    return (
      <div className="cx-memory-confirm" role="alertdialog" aria-label={t(COPY.confirmTitle)}>
        <Text variant="h3">{t(COPY.confirmTitle)}</Text>
        <Text variant="small">{t(DELETE_CONFIRM)}</Text>
        <Stack direction="row" gap={8} justify="end">
          <Button onClick={props.onCancelDelete}>{t(COPY.cancel)}</Button>
          <Button variant="danger-solid" loading={props.pending} onClick={props.onConfirmDelete}>
            {t(COPY.delete)}
          </Button>
        </Stack>
      </div>
    );
  }
  return (
    <Stack direction="row" gap={8} justify="end">
      {props.editable ? <Button onClick={props.onStartEdit}>{t(COPY.edit)}</Button> : null}
      {props.canDelete ? (
        <Button variant="danger" onClick={props.onStartDelete}>
          {t(COPY.delete)}
        </Button>
      ) : null}
    </Stack>
  );
}

function DetailBody({ children }: { children: ReactNode }) {
  const { t } = useLocale();
  const ref = useRef<HTMLElement>(null);
  const [overflow, setOverflow] = useState(false);

  // The frame can stay the same size while its contents reflow or switch to the edit form.
  useEffect(() => {
    const region = ref.current;
    if (!region) return;
    const measure = () => {
      const next = region.scrollHeight > region.clientHeight;
      if (next !== overflow) setOverflow(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    for (const child of region.children) observer.observe(child);
    return () => observer.disconnect();
  });

  return (
    <section
      ref={ref}
      className="cx-memory-panel-body"
      aria-label={t(COPY.details)}
      tabIndex={overflow ? 0 : undefined}
    >
      {children}
    </section>
  );
}

/** The open memory: its fields, links, edit (own memories) and delete with the confirmation. */
export function DetailPanel(props: DetailPanelProps) {
  const { t } = useLocale();
  const { detail, locale } = props;
  const [mode, setMode] = useState<"view" | "edit" | "confirm">("view");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);

  if (detail === null) {
    return (
      <aside
        ref={props.panelRef}
        tabIndex={-1}
        className="cx-memory-panel"
        aria-label={t(COPY.loading)}
        aria-busy="true"
      >
        <div className="cx-memory-panel-head">
          <Spinner size={12} />
          <span className="cx-memory-grow" />
          <Button variant="ghost" aria-label={t(COPY.close)} onClick={props.onClose}>
            <Icon name="x" size={14} />
          </Button>
        </div>
      </aside>
    );
  }

  const L = (c: Copy) => c[locale];
  const rows = buildDetailRows(detail, props.editable, locale, t);

  return (
    <aside ref={props.panelRef} tabIndex={-1} className="cx-memory-panel" aria-label={detail.path}>
      <div className="cx-memory-panel-head">
        <TypeDot type={detail.type} />
        <span className="cx-memory-panel-path">{detail.path}</span>
        <Badge>{L(TYPE_LABEL[detail.type])}</Badge>
        <span className="cx-memory-grow" />
        <Button variant="ghost" aria-label={t(COPY.close)} onClick={props.onClose}>
          <Icon name="x" size={14} />
        </Button>
      </div>
      <DetailBody>
        {mode === "edit" ? (
          <DetailEditForm
            detailId={detail.id}
            description={description}
            body={body}
            pending={pending}
            onDescriptionChange={setDescription}
            onBodyChange={setBody}
            onCancel={() => setMode("view")}
            onSubmit={() => {
              setPending(true);
              void props.onSave(detail.id, description, body).then((ok) => {
                setPending(false);
                if (ok) setMode("view");
              });
            }}
          />
        ) : (
          <>
            <Text>{detail.description}</Text>
            <div className="cx-memory-markdown">{detail.body}</div>
            <DetailLinks links={detail.links} onOpen={props.onOpen} />
            <KeyValue keyWidth="12ch" rows={rows} />
            <DetailActions
              mode={mode}
              editable={props.editable}
              canDelete={props.canDelete}
              pending={pending}
              onStartEdit={() => {
                setDescription(detail.description);
                setBody(detail.body);
                setMode("edit");
              }}
              onStartDelete={() => setMode("confirm")}
              onCancelDelete={() => setMode("view")}
              onConfirmDelete={() => {
                setPending(true);
                void props.onDelete(detail.id).finally(() => setPending(false));
              }}
            />
            {!props.editable ? (
              <Text variant="small" tone="muted">
                {t(COPY.readOnly)}
              </Text>
            ) : null}
          </>
        )}
      </DetailBody>
    </aside>
  );
}
