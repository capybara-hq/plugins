import {
  Badge,
  Button,
  CopyField,
  Dialog,
  Field,
  FormPage,
  FormSection,
  KeyValue,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Text,
  useLocale,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import { effortsFor } from "../efforts.js";
import { LOGIN_COMMAND, LOGOUT_COMMAND, UPGRADE_COMMAND } from "../guidance.js";
import { ACTION_REMOVE, ACTION_SET_DEFAULTS, ACTION_SET_SHOW_IN_PICKER } from "../page-types.js";
import { Hint, Status, Tier, WindowMeter } from "./cards.js";
import { COPY, effortLabel, TIERS, UI, words } from "./copy.js";
import { Refresh } from "./refresh.js";
import { type Entry, key, type Run, stamp, title } from "./state.js";

export function Detail({ entry, back, run }: { entry: Entry; back: () => void; run: Run }) {
  const { a, d, s, usage, rows, now } = entry,
    { t, locale } = useLocale();
  const saved = a.defaults,
    initial = saved.mode || a.defaultMode || "";
  const [model, setModel] = useState(saved.model ?? ""),
    [pickedEffort, setEffort] = useState(saved.effort ?? ""),
    [mode, setMode] = useState(initial),
    [shown, setShown] = useState(a.showInPicker);
  const [dialog, setDialog] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const efforts = effortsFor(a, model);
  const effort = efforts.includes(pickedEffort) ? pickedEffort : "";
  const changed =
    model !== (saved.model ?? "") || effort !== (saved.effort ?? "") || mode !== initial;
  const dirty = Number(changed) + Number(shown !== a.showInPicker);
  const selected = a.modes.find((m) => m.id === mode);
  const save = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    let problem = changed
      ? await run(ACTION_SET_DEFAULTS, { ...key(d, a), model, effort, mode })
      : null;
    if (!problem && shown !== a.showInPicker)
      problem = await run(ACTION_SET_SHOW_IN_PICKER, { ...key(d, a), showInPicker: shown });
    setBusy(false);
    setError(problem);
    if (!problem) back();
  };
  const remove = async () => {
    setBusy(true);
    const message = await run(ACTION_REMOVE, key(d, a));
    setBusy(false);
    setDialog(false);
    setError(message);
    if (!message) back();
  };
  const own = { value: "", label: t(UI.other) };
  const old =
    saved.model && !a.models.some((m) => m.id === saved.model)
      ? [
          {
            value: saved.model,
            label: saved.model + (a.defaultModelUnavailable ? ` (${t(UI.unlisted)})` : ""),
            disabled: true,
          },
        ]
      : [];
  const facts = [
    { k: t(UI.version), v: a.version },
    { k: t(UI.minimum), v: a.minVersion },
    { k: t(UI.tested), v: a.testedUpTo === "unverified" ? t(UI.untested) : a.testedUpTo },
    {
      k: t(UI.source),
      v:
        a.installSource === "unknown"
          ? undefined
          : a.installSource === "official"
            ? t(words("官方", "Official"))
            : a.installSource === "homebrew"
              ? "Homebrew"
              : a.installSource,
    },
    { k: t(UI.checked), v: a.checkedAt && stamp(a.checkedAt, locale) },
  ].filter((row) => row.v);
  const commands = [
    [t(UI.upgrade), UPGRADE_COMMAND[a.kind]],
    [t(UI.login), LOGIN_COMMAND[a.kind]],
    [t(UI.logout), LOGOUT_COMMAND[a.kind]],
  ] as const;
  return (
    <FormPage
      header={{ title: a.label, description: d.name }}
      actionRow={{
        unsaved: dirty,
        cancel: { label: t(UI.back), onSelect: back, disabled: busy },
        primary: { label: t(COPY.save), loading: busy, disabled: !dirty, onSelect: save },
      }}
    >
      <FormSection id="status" title={t(UI.status)} marks={<Status s={s} />}>
        <Stack gap={12}>
          <Hint entry={entry} />
          {facts.length > 0 && (
            <KeyValue variant="facts" keyWidth={locale === "zh" ? "8ch" : "12ch"} rows={facts} />
          )}
          {a.executablePath && (
            <Stack gap={4}>
              <Text variant="small" tone="muted">
                {t(UI.path)}
              </Text>
              <Text variant="small" pre>
                {a.executablePath}
              </Text>
            </Stack>
          )}
          {a.loggedIn !== undefined && (
            <Text variant="small">
              {t(UI.probe)} ·{" "}
              {t(a.loggedIn === null ? UI.unknown : a.loggedIn ? UI.signedIn : UI.signedOut)}
            </Text>
          )}
          {a.loginHint && (
            <Text variant="small" tone="muted">
              {t(a.loginHint)}
            </Text>
          )}
          <Refresh run={run} d={d} check />
        </Stack>
      </FormSection>
      <FormSection id="defaults" title={t(COPY.defaults)} description={t(COPY.scope)}>
        <Stack gap={16}>
          <Field label={t(COPY.model)}>
            <Select
              searchable
              aria-label={t(COPY.model)}
              value={model}
              onChange={(e) => {
                const next = e.target.value;
                setModel(next);
                if (!effortsFor(a, next).includes(pickedEffort)) setEffort("");
              }}
              disabled={busy}
              options={[
                own,
                ...old,
                ...a.models.map((m) => ({
                  value: m.id,
                  label: m.label === m.id ? m.label : `${m.label} · ${m.id}`,
                })),
              ]}
            />
          </Field>
          {a.defaultModelUnavailable && model === saved.model && (
            <Text tone="warn" variant="small">
              {t(UI.invalid)}
            </Text>
          )}
          {efforts.length > 0 && (
            <Field label={t(COPY.effort)}>
              <Select
                aria-label={t(COPY.effort)}
                value={effort}
                onChange={(e) => setEffort(e.target.value)}
                disabled={busy}
                options={[own, ...efforts.map((id) => ({ value: id, label: t(effortLabel(id)) }))]}
              />
            </Field>
          )}
          {a.modes.length > 0 && (
            <Stack gap={8}>
              <Text>{t(COPY.mode)}</Text>
              <RadioGroup
                label={t(COPY.mode)}
                value={mode}
                onChange={setMode}
                disabled={busy}
                options={a.modes.map((m) => ({
                  value: m.id,
                  label: (
                    <>
                      {t(m.label).toLowerCase() !== t(TIERS[m.tier]).toLowerCase() &&
                        `${t(m.label)} `}
                      <Tier tier={m.tier} />
                    </>
                  ),
                  description:
                    m.mayAsk && m.id === mode
                      ? [t(COPY[m.tier]), t(COPY.confirmation)].join(" ")
                      : t(COPY[m.tier]),
                }))}
              />
              {selected?.requiresOwnerReview && (
                <Text tone="warn" variant="small">
                  {t(COPY.review)} {t(COPY.policy)}
                </Text>
              )}
              {selected?.tier === "auto" && (
                <Text variant="small" tone="muted">
                  {t(COPY.risk)}
                </Text>
              )}
            </Stack>
          )}
        </Stack>
      </FormSection>
      <FormSection id="quota" title={t(COPY.remaining)}>
        <Stack gap={16}>
          {rows.length ? (
            <>
              {(usage?.account || usage?.plan) && (
                <Stack direction="row" align="center" wrap>
                  {usage.plan && <Badge>{usage.plan}</Badge>}
                  <Text variant="small" tone="muted">
                    {usage.account}
                  </Text>
                </Stack>
              )}
              {rows.map((w) => (
                <WindowMeter key={w.id} row={w} now={now} detail />
              ))}
              {usage && (
                <Text variant="small" tone="muted">
                  {t(UI.fetched)} · {stamp(usage.fetchedAt, locale)}
                </Text>
              )}
            </>
          ) : (
            <Text variant="small" tone="muted">
              {usage?.unsupported || t(COPY.usageNotAvailable)}
            </Text>
          )}
          {!usage?.unsupported && <Refresh d={d} run={run} />}
        </Stack>
      </FormSection>
      <FormSection id="visibility" title={t(UI.visibility)} description={t(UI.visibilityHint)}>
        <Stack direction="row" justify="between" align="center" gap={12}>
          <Text>{t(UI.show)}</Text>
          <Switch label={t(UI.show)} checked={shown} onChange={setShown} disabled={busy} />
        </Stack>
      </FormSection>
      <FormSection
        id="maintenance"
        title={t(UI.maintenance)}
        description={t(
          words(`复制命令，在 ${d.name} 的终端运行。`, `Copy commands and run them on ${d.name}.`),
        )}
      >
        <Stack gap={16}>
          {commands.map(([label, value]) =>
            value ? <CopyField key={label} label={label} value={value} /> : null,
          )}
          <Button variant="danger" disabled={busy} onClick={() => setDialog(true)}>
            {t(UI.drop)}
          </Button>
        </Stack>
      </FormSection>
      {error && <Text tone="fail">{error}</Text>}
      <Dialog
        title={t(UI.confirm)}
        open={dialog}
        onOpenChange={setDialog}
        danger
        initialFocus="cancel"
        footer={
          <Stack direction="row" wrap>
            <Button disabled={busy} onClick={() => setDialog(false)}>
              {t(COPY.cancel)}
            </Button>
            <Button variant="danger-solid" loading={busy} onClick={remove}>
              {t(COPY.remove)}
            </Button>
          </Stack>
        }
      >
        <Stack>
          <Text variant="h3">{title(d, a)}</Text>
          <Text variant="prose">{t(UI.keep)}</Text>
        </Stack>
      </Dialog>
    </FormPage>
  );
}
