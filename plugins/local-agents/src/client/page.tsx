import {
  Badge,
  Button,
  Checkbox,
  DetailPage,
  EmptyState,
  Field,
  ItemList,
  ItemListItem,
  RadioGroup,
  Select,
  Stack,
  Text,
  UsageMeter,
  useAction,
  useLocale,
  usePluginQuery,
} from "@capybara-hq/plugin-client";
import { useEffect, useState } from "react";
import {
  ACTION_ADD,
  ACTION_REFRESH_USAGE,
  ACTION_REMOVE,
  ACTION_SET_DEFAULTS,
  type AgentView,
  type DevicesResult,
  type DeviceView,
  QUERY_DEVICES,
  QUERY_USAGE,
  RESTARTING,
  type Step,
  type UsageResult,
  type UsageView,
} from "../page-types.js";
import { COPY, type Copy, percentLeft, resets } from "./copy.js";

/** A window with less than this left is shown as a warning. */
const LOW_PERCENT = 10;
/** A background probe's answer is read again after this long, at most this many times. */
const POLL_MS = 5000;
// a start waits for the owner's dialog on the machine for up to 90 s: poll for two minutes
const POLL_MAX = 24;

const STATUS: Record<AgentView["status"], { label: Copy; tone: "accent" | "warn" | "default" }> = {
  ready: { label: COPY.ready, tone: "accent" },
  pending: { label: COPY.pending, tone: "warn" },
  not_added: { label: COPY.notAdded, tone: "default" },
  unknown: { label: COPY.unknown, tone: "default" },
};

function useWhen(): (iso: string | null) => string | null {
  const { locale } = useLocale();
  return (iso) => {
    if (iso === null) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  };
}

/** What the person must do next: the sentence, and the command with a copy action. */
function StepBlock({ step }: { step: Step }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  return (
    <Stack gap={4}>
      <Text variant="small" tone="warn">
        {t(step.text)}
      </Text>
      {step.command !== undefined && (
        <Stack direction="row" gap={8} align="center" wrap>
          <Text pre>{step.command}</Text>
          <Button
            variant="ghost"
            onClick={() => {
              const command = step.command as string;
              void navigator.clipboard?.writeText(command).then(() => setCopied(true));
            }}
          >
            {t(copied ? COPY.copied : COPY.copy)}
          </Button>
        </Stack>
      )}
    </Stack>
  );
}

function UsageBlock({ usage, measuring }: { usage: UsageView | undefined; measuring: boolean }) {
  const { t } = useLocale();
  const when = useWhen();
  if (usage === undefined || usage.windows === undefined)
    return (
      <Text variant="small" tone="muted">
        {usage?.unsupported ?? t(measuring ? COPY.usageMeasuring : COPY.usageNotAvailable)}
      </Text>
    );
  const who = [usage.plan, usage.account].filter((x): x is string => x !== undefined);
  return (
    <Stack gap={4}>
      {who.length > 0 && (
        <Text variant="small" tone="muted">
          {who.join(" · ")}
        </Text>
      )}
      {usage.windows.length === 0 && (
        <Text variant="small" tone="muted">
          {t(COPY.usageNotAvailable)}
        </Text>
      )}
      {usage.windows.map((w) => {
        const low = w.leftPercent < LOW_PERCENT;
        const reset = when(w.resetsAt);
        return (
          <Stack key={w.id} gap={4}>
            <Stack direction="row" gap={8} align="center" wrap>
              <Text variant="small">{w.label}</Text>
              <Text variant="small" tone={low ? "warn" : "ink"}>
                {t(percentLeft(w.leftPercent))}
              </Text>
              {low && <Badge tone="warn">{t(COPY.low)}</Badge>}
              {reset !== null && (
                <Text variant="small" tone="muted">
                  {t(resets(reset))}
                </Text>
              )}
            </Stack>
            <UsageMeter label={`${w.label} · ${t(COPY.remaining)}`} pct={w.leftPercent} />
          </Stack>
        );
      })}
    </Stack>
  );
}

function ModeNotes({ agent, id }: { agent: AgentView; id: string | undefined }) {
  const { t } = useLocale();
  const mode = agent.modes.find((m) => m.id === (id || agent.defaultMode));
  return (
    <>
      {mode?.mayAsk && <Text variant="small">{t(COPY.confirmation)}</Text>}
      {mode?.tier === "auto" && <Text variant="small">{t(COPY.risk)}</Text>}
    </>
  );
}

function DefaultsForm({
  agent,
  busy,
  onSave,
  onCancel,
}: {
  agent: AgentView;
  busy: boolean;
  onSave(v: { model: string; effort: string; mode: string }): void;
  onCancel(): void;
}) {
  const { t } = useLocale();
  const [model, setModel] = useState(agent.defaults.model ?? "");
  const [effort, setEffort] = useState(agent.defaults.effort ?? "");
  const [mode, setMode] = useState(agent.defaults.mode ?? agent.defaultMode ?? "");
  const own = { value: "", label: t(COPY.agentDefault) };
  return (
    <Stack gap={8}>
      <Text variant="small">{t(COPY.scope)}</Text>
      {agent.models.length > 0 && (
        <Field label={t(COPY.model)}>
          <Select
            aria-label={t(COPY.model)}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            options={[own, ...agent.models.map((m) => ({ value: m.id, label: m.label }))]}
          />
        </Field>
      )}
      {agent.efforts.length > 0 && (
        <Field label={t(COPY.effort)}>
          <Select
            aria-label={t(COPY.effort)}
            value={effort}
            onChange={(e) => setEffort(e.target.value)}
            options={[own, ...agent.efforts.map((x) => ({ value: x, label: x }))]}
          />
        </Field>
      )}
      {agent.modes.length > 0 && <Text>{t(COPY.mode)}</Text>}
      {agent.modes.length > 0 && (
        <RadioGroup
          label={t(COPY.mode)}
          value={mode}
          onChange={setMode}
          disabled={busy}
          options={agent.modes.map((m) => ({
            value: m.id,
            label: t(m.label),
            description: [
              t(COPY[m.tier]),
              m.requiresOwnerReview ? t(COPY.review) : "",
              m.mayAsk ? t(COPY.confirmation) : "",
              m.tier === "auto" ? t(COPY.risk) : "",
            ]
              .filter(Boolean)
              .join(" "),
          }))}
        />
      )}
      <Stack direction="row" gap={8} wrap>
        <Button
          variant="primary"
          loading={busy}
          onClick={() =>
            onSave({
              model,
              effort,
              mode: mode === agent.defaultMode && !agent.defaults.mode ? "" : mode,
            })
          }
        >
          {t(COPY.save)}
        </Button>
        <Button variant="default" onClick={onCancel}>
          {t(COPY.cancel)}
        </Button>
      </Stack>
    </Stack>
  );
}

interface RowProps {
  device: DeviceView;
  agent: AgentView;
  usage: UsageView | undefined;
  measuring: boolean;
  /** Runs an action of this row; resolves the refusal text, or null when it went through. */
  run(id: string, payload: Record<string, string | string[]>): Promise<string | null>;
}

function AgentRow({
  device,
  agent,
  usage,
  measuring,
  run,
  editing,
  edit,
}: RowProps & { editing: boolean; edit(open: boolean): void }) {
  const { t } = useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const key = { deviceId: device.deviceId, kind: agent.kind };

  const go = async (id: string, extra: Record<string, string> = {}) => {
    setBusy(id);
    const failure = await run(id, { ...key, ...extra });
    setError(failure);
    setBusy(null);
    return !failure;
  };

  const status = STATUS[agent.status];
  const version = agent.versionStatus;

  return (
    <ItemListItem
      title={agent.label}
      {...(agent.version !== undefined && { code: agent.version })}
      marks={<Badge tone={status.tone}>{t(status.label)}</Badge>}
    >
      <Stack gap={8}>
        {!device.restarting && agent.step !== undefined && device.step === undefined && (
          <StepBlock step={agent.step} />
        )}
        {device.online && !device.restarting && !device.step && !agent.step && (
          <>
            {agent.loginHint && <Text variant="small">{t(agent.loginHint)}</Text>}
            {version && version !== "verified" && (
              <Text variant="small">
                {t(version === "unknown" ? COPY.unknownVersion : COPY[version])}
              </Text>
            )}
            {agent.kind === "copilot" && <Text variant="small">{t(COPY.policy)}</Text>}
            {!editing && <ModeNotes agent={agent} id={agent.defaults.mode} />}
          </>
        )}
        {error !== null && (
          <Text variant="small" tone="fail">
            {error}
          </Text>
        )}
        {device.online && <UsageBlock usage={usage} measuring={measuring} />}
        {(!editing || !device.online) && (
          <Stack direction="row" gap={8} wrap>
            {device.online && !device.restarting && (
              <Button variant="default" onClick={() => edit(true)}>
                {t(COPY.defaults)}
              </Button>
            )}
            <Button
              variant="default"
              loading={busy === ACTION_REMOVE}
              onClick={() => go(ACTION_REMOVE)}
            >
              {t(COPY.remove)}
            </Button>
          </Stack>
        )}
        {editing && device.online && (
          <DefaultsForm
            agent={agent}
            busy={busy === ACTION_SET_DEFAULTS}
            onCancel={() => edit(false)}
            onSave={async (v) => {
              if (await go(ACTION_SET_DEFAULTS, v)) edit(false);
            }}
          />
        )}
      </Stack>
    </ItemListItem>
  );
}

function DeviceSection({
  device,
  usage,
  measuring,
  run,
}: {
  device: DeviceView;
  usage: UsageView[];
  measuring: boolean;
  run: RowProps["run"];
}) {
  const { t } = useLocale();
  const [refreshing, setRefreshing] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [checked, setChecked] = useState<string[]>([]);
  const [showSelection, setShowSelection] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const registered = device.agents.filter((a) => a.status !== "not_added");
  const unavailable = device.agents.filter(
    (a) => a.status === "not_added" && a.found === false && a.unavailable && a.step,
  );
  const found = device.agents.filter((a) => a.status === "not_added" && a.found === true);
  const kinds = found.filter((a) => checked.includes(a.kind) && !a.step).map((a) => a.kind);
  const available = device.online && !device.restarting && !device.starting && !device.step;
  async function add() {
    if (!kinds.length || adding) return;
    setAdding(true);
    const failure = await run(ACTION_ADD, { deviceId: device.deviceId, kinds });
    setError(failure);
    if (!failure) {
      setEditing(kinds[0]);
      setShowSelection(false);
      setChecked([]);
    }
    setAdding(false);
  }
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={8} align="center" justify="between" wrap>
        <Stack direction="row" gap={8} align="center" wrap>
          <Text variant="h2">{device.name}</Text>
          <Badge tone={device.online ? "accent" : "default"}>
            {t(device.online ? COPY.online : COPY.offline)}
          </Badge>
        </Stack>
        {device.online && !device.restarting && (
          <Button
            variant="default"
            loading={refreshing}
            onClick={async () => {
              setRefreshing(true);
              setError(await run(ACTION_REFRESH_USAGE, { deviceId: device.deviceId }));
              setRefreshing(false);
            }}
          >
            {t(registered.length ? COPY.refreshDevice : COPY.scan)}
          </Button>
        )}
      </Stack>
      {!device.online && (
        <Text variant="small" tone="muted">
          {t(COPY.offlineMessage)}
        </Text>
      )}
      {device.restarting && (
        <Text variant="small" tone="muted">
          {t(RESTARTING)}
        </Text>
      )}
      {!device.restarting && device.starting === true && (
        <Text variant="small" tone="muted">
          {t(COPY.starting)}
        </Text>
      )}
      {!device.restarting && device.step !== undefined && <StepBlock step={device.step} />}
      {available && found.length > 0 && registered.length > 0 && (
        <Stack direction="row">
          <Button variant="default" onClick={() => setShowSelection(!showSelection)}>
            {t(showSelection ? COPY.cancel : COPY.more)}
          </Button>
        </Stack>
      )}
      {available && found.length > 0 && (showSelection || !registered.length) && (
        <Stack gap={8}>
          <Text variant="small">{t(COPY.selection)}</Text>
          {found.map((a) => (
            <Stack key={a.kind} gap={4}>
              <Checkbox
                label={[a.label, a.version].filter(Boolean).join(" · ")}
                checked={kinds.includes(a.kind)}
                disabled={adding || !!a.step}
                onChange={(on) =>
                  setChecked((prev) => (on ? [...prev, a.kind] : prev.filter((k) => k !== a.kind)))
                }
              />
              {a.step && <StepBlock step={a.step} />}
              {a.loginHint && <Text variant="small">{t(a.loginHint)}</Text>}
            </Stack>
          ))}
          <Stack direction="row">
            <Button variant="primary" loading={adding} disabled={!kinds.length} onClick={add}>
              {t(COPY.add)}
            </Button>
          </Stack>
        </Stack>
      )}
      {available && unavailable.map((a) => a.step && <StepBlock key={a.kind} step={a.step} />)}
      {available && !registered.length && !found.length && !unavailable.length && (
        <Text variant="small">{t(measuring ? COPY.scanning : COPY.none)}</Text>
      )}
      {error && (
        <Text variant="small" tone="fail">
          {error}
        </Text>
      )}
      {registered.length > 0 && (
        <ItemList label={`${device.name} · ${t(COPY.agentsLabel)}`}>
          {registered.map((agent) => (
            <AgentRow
              key={agent.kind}
              device={device}
              agent={agent}
              editing={editing === agent.kind}
              edit={(open) => setEditing(open ? agent.kind : undefined)}
              usage={usage.find((u) => u.deviceId === device.deviceId && u.kind === agent.kind)}
              measuring={measuring}
              run={run}
            />
          ))}
        </ItemList>
      )}
    </Stack>
  );
}

/** The local agents page (`org.page` "agents"). The server half is `../page.ts`. */
export function AgentsPage() {
  const { t } = useLocale();
  const action = useAction();
  const devices = usePluginQuery<DevicesResult>(QUERY_DEVICES, {});
  const usage = usePluginQuery<UsageResult>(QUERY_USAGE, {});
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [polls, setPolls] = useState(0);

  const awaitingConsent = devices.data?.devices.some((d) => d.starting);
  const measuring = devices.data?.refreshing === true || usage.data?.refreshing === true;
  // a passive load asked the devices for fresh probes: read their answers once they are in
  useEffect(() => {
    if (!measuring) {
      setPolls(0);
      return;
    }
    if (polls >= POLL_MAX) return;
    const timer = setTimeout(
      () => {
        setPolls(polls + 1);
        devices.refetch();
        usage.refetch();
      },
      awaitingConsent && polls < 3 ? 1500 : POLL_MS,
    );
    return () => clearTimeout(timer);
  }, [measuring, awaitingConsent, polls, devices.refetch, usage.refetch]);

  /** Runs an action; a result without `invalidate` is a refusal whose toast is the fix. */
  const run: RowProps["run"] = async (id, payload) => {
    try {
      const out = await action(id, { payload });
      setPolls(0);
      return out.invalidate === undefined ? (out.toast ?? t(COPY.actionFailed)) : null;
    } catch {
      return t(COPY.actionFailed);
    }
  };

  const header = {
    title: t(COPY.title),
    description: t(COPY.intro),
    actions: [
      {
        label: t(COPY.refreshAll),
        icon: "refresh" as const,
        variant: "default" as const,
        loading: refreshingAll,
        disabled: !(devices.data?.devices ?? []).some((d) => d.online),
        onSelect: async () => {
          setRefreshingAll(true);
          await run(ACTION_REFRESH_USAGE, {});
          setRefreshingAll(false);
        },
      },
    ],
  };

  if (devices.status === "error")
    return (
      <DetailPage header={header}>
        <EmptyState
          text={t(COPY.loadFailed)}
          action={{ label: t(COPY.retry), variant: "default", onSelect: devices.refetch }}
          size="page"
        />
      </DetailPage>
    );
  if (devices.data === undefined) return <DetailPage header={header} loading={{ blocks: 2 }} />;
  if (devices.data.devices.length === 0)
    return (
      <DetailPage header={header}>
        <EmptyState text={t(COPY.noDevices)} hint={t(COPY.noDevicesHint)} size="page" />
      </DetailPage>
    );
  return (
    <DetailPage header={header}>
      <Stack gap={24}>
        {measuring && polls >= POLL_MAX && <Text tone="warn">{t(COPY.timeout)}</Text>}
        {awaitingConsent && (
          <Button
            variant="default"
            onClick={() => {
              setPolls(0);
              devices.refetch();
            }}
          >
            {t(COPY.check)}
          </Button>
        )}
        {devices.data.devices.map((d) => (
          <DeviceSection
            key={d.deviceId}
            device={d}
            usage={usage.data?.usage ?? []}
            measuring={measuring}
            run={run}
          />
        ))}
      </Stack>
    </DetailPage>
  );
}
