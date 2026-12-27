import {
  CopyField,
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
import { useEffect, useState } from "react";
import { effortsFor } from "../efforts.js";
import { LOGIN_COMMAND, LOGOUT_COMMAND, UPGRADE_COMMAND } from "../guidance.js";
import { ACTION_SET_DEFAULTS, ACTION_SET_SHOW_IN_PICKER } from "../page-types.js";
import { Hint, QuotaDisplay, Status, Tier } from "./cards.js";
import { COPY, effortLabel, TIERS, UI, words } from "./copy.js";
import { Refresh } from "./refresh.js";
import { type Entry, key, type Run, stamp } from "./state.js";

function ToolStatus({ entry, run }: { entry: Entry; run: Run }) {
  const { a, d, s } = entry;
  const { t, locale } = useLocale();
  const sources = {
    unknown: undefined,
    official: t(words("官方", "Official")),
    homebrew: "Homebrew",
  };
  const source = a.installSource;
  const login = a.loggedIn ? UI.signedIn : UI.signedOut;
  const facts = [
    { k: t(UI.version), v: a.version },
    { k: t(UI.minimum), v: a.minVersion },
    { k: t(UI.tested), v: a.testedUpTo === "unverified" ? t(UI.untested) : a.testedUpTo },
    {
      k: t(UI.source),
      v:
        source && (source === "unknown" || source === "official" || source === "homebrew")
          ? sources[source]
          : source,
    },
    { k: t(UI.checked), v: a.checkedAt && stamp(a.checkedAt, locale) },
  ].filter((row) => row.v);
  return (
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
            {t(UI.probe)} · {t(a.loggedIn === null ? UI.unknown : login)}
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
  );
}

function Modes({
  a,
  busy,
  mode,
  setMode,
}: {
  a: Entry["a"];
  busy: boolean;
  mode: string;
  setMode: (id: string) => void;
}) {
  const { t } = useLocale();
  if (!a.modes.length) return null;
  const selected = a.modes.find((m) => m.id === mode);
  return (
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
              {t(m.label).toLowerCase() !== t(TIERS[m.tier]).toLowerCase() && `${t(m.label)} `}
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
  );
}

function modelOptions(a: Entry["a"]) {
  const saved = a.defaults.model;
  const reported = a.models.map((m) => ({
    value: m.id,
    label: m.label === m.id ? m.label : `${m.label} · ${m.id}`,
  }));
  // A missing report can leave a saved choice unresolved. Show that choice
  // without offering it as a new value.
  if (!saved || a.defaultModelUnavailable || reported.some((m) => m.value === saved))
    return reported;
  return [{ value: saved, label: saved, disabled: true }, ...reported];
}

/** Only user edits override a new report. A disappearing model also invalidates
 * its effort, even when that effort happens to exist on the fallback model. */
function useDefaults(a: Entry["a"]) {
  const [modelEdit, setModel] = useState<string>();
  const [modeEdit, setMode] = useState<string>();
  const [effortEdit, setEffort] = useState<string>();
  const saved = a.defaults;
  const initialMode = saved.mode || a.defaultMode || "";
  const initialModel = a.defaultModelUnavailable ? "" : (saved.model ?? "");
  const initialEffort = effortsFor(a, initialModel).includes(saved.effort ?? "")
    ? (saved.effort ?? "")
    : "";
  const lostModel = !!modelEdit && !a.models.some((m) => m.id === modelEdit);
  const lostMode = !!modeEdit && !a.modes.some((m) => m.id === modeEdit);
  const mode = lostMode ? initialMode : (modeEdit ?? initialMode);
  const model = lostModel ? initialModel : (modelEdit ?? initialModel);
  const efforts = effortsFor(a, model);
  const lostEffort = !!effortEdit && !efforts.includes(effortEdit);
  const picked = lostModel || lostEffort ? initialEffort : (effortEdit ?? initialEffort);
  const effort = efforts.includes(picked) ? picked : "";
  // Drop invalid overrides permanently so a later scan cannot restore them.
  useEffect(() => {
    if (lostModel) setModel(undefined);
    if (lostMode) setMode(undefined);
    if (lostModel || lostEffort) setEffort(undefined);
  }, [lostModel, lostMode, lostEffort]);
  const changed = model !== initialModel || effort !== initialEffort || mode !== initialMode;
  return { model, effort, mode, efforts, changed, setModel, setEffort, setMode };
}

export function Detail({ entry, back, run }: { entry: Entry; back: () => void; run: Run }) {
  const { a, d } = entry,
    { t } = useLocale();
  const { model, effort, mode, efforts, changed, setModel, setEffort, setMode } = useDefaults(a);
  const [visibility, setShown] = useState<boolean>();
  const shown = visibility ?? a.showInPicker;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const dirty = Number(changed) + Number(shown !== a.showInPicker);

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
  const own = { value: "", label: t(UI.other) };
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
      <ToolStatus entry={entry} run={run} />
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
                if (!effortsFor(a, next).includes(effort)) setEffort("");
              }}
              disabled={busy}
              options={[own, ...modelOptions(a)]}
            />
          </Field>
          {a.defaultModelUnavailable && !model && (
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
          <Modes a={a} busy={busy} mode={mode} setMode={setMode} />
        </Stack>
      </FormSection>
      <FormSection id="quota" title={t(COPY.remaining)}>
        <Stack gap={16}>
          <QuotaDisplay entry={entry} />
          <Refresh d={d} run={run} />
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
        </Stack>
      </FormSection>
      {error && <Text tone="fail">{error}</Text>}
    </FormPage>
  );
}
