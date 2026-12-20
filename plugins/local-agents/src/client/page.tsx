import {
  Badge,
  Button,
  DetailPage,
  EmptyState,
  Field,
  ItemList,
  ItemListItem,
  Select,
  Stack,
  Text,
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
import { COPY, type Copy, detected, percentLeft, resets } from "./copy.js";

/** A window with less than this left is shown as a warning. */
const LOW_PERCENT = 10;
/** The bar's width in cells. */
const BAR_CELLS = 10;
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

/** The bar of a window: filled cells for what is left. */
export function bar(leftPercent: number): string {
  const filled = Math.round((Math.max(0, Math.min(100, leftPercent)) / 100) * BAR_CELLS);
  return "█".repeat(filled) + "░".repeat(BAR_CELLS - filled);
}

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
          <Stack key={w.id} direction="row" gap={8} align="center" wrap>
            <Text variant="small">{w.label}</Text>
            <Text variant="small" pre tone={low ? "warn" : "ink"}>
              {bar(w.leftPercent)}
            </Text>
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
  const [mode, setMode] = useState(agent.defaults.mode ?? "");
  const own = { value: "", label: t(COPY.agentDefault) };
  return (
    <Stack gap={8}>
      <Field label={t(COPY.model)}>
        <Select
          aria-label={t(COPY.model)}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          options={[own, ...agent.models.map((m) => ({ value: m.id, label: m.label }))]}
        />
      </Field>
      <Field label={t(COPY.effort)}>
        <Select
          aria-label={t(COPY.effort)}
          value={effort}
          onChange={(e) => setEffort(e.target.value)}
          options={[own, ...agent.efforts.map((x) => ({ value: x, label: x }))]}
        />
      </Field>
      <Text variant="small">{t(COPY.modeRestart)}</Text>
      <Field label={t(COPY.mode)}>
        <Select
          aria-label={t(COPY.mode)}
          value={mode}
          onChange={(e) => setMode(e.target.value)}
          options={[
            own,
            ...agent.modes.map((m) => ({
              value: m.id,
              label: t(m.label),
            })),
          ]}
        />
      </Field>
      <ModeNotes agent={agent} id={mode} />
      <Stack direction="row" gap={8} wrap>
        <Button variant="primary" loading={busy} onClick={() => onSave({ model, effort, mode })}>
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
  run(id: string, payload: Record<string, string>): Promise<string | null>;
}

function AgentRow({ device, agent, usage, measuring, run }: RowProps) {
  const { t } = useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const key = { deviceId: device.deviceId, kind: agent.kind };

  const go = async (id: string, extra: Record<string, string> = {}) => {
    setBusy(id);
    setError(await run(id, { ...key, ...extra }));
    setBusy(null);
  };

  const added = agent.status !== "not_added";
  const status = STATUS[agent.status];
  const version = agent.versionStatus;

  const detail =
    agent.status === "not_added"
      ? agent.found === true
        ? t(detected(agent.version ?? ""))
        : agent.found === false
          ? t(COPY.notFound)
          : undefined
      : undefined;

  return (
    <ItemListItem
      title={agent.label}
      {...(added && agent.version !== undefined && { code: agent.version })}
      marks={<Badge tone={status.tone}>{t(status.label)}</Badge>}
      {...(detail !== undefined && { meta: detail })}
      actions={
        device.online && !device.restarting && !added && !agent.step ? (
          <Button variant="default" loading={busy === ACTION_ADD} onClick={() => go(ACTION_ADD)}>
            {t(COPY.add)}
          </Button>
        ) : added ? (
          <Stack direction="row" gap={8} wrap>
            {device.online && (
              <Button variant="default" onClick={() => setEditing(!editing)}>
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
        ) : undefined
      }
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
        {added && device.online && <UsageBlock usage={usage} measuring={measuring} />}
        {editing && added && (
          <DefaultsForm
            agent={agent}
            busy={busy === ACTION_SET_DEFAULTS}
            onCancel={() => setEditing(false)}
            onSave={async (v) => {
              await go(ACTION_SET_DEFAULTS, v);
              setEditing(false);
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
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={8} align="center" justify="between" wrap>
        <Stack direction="row" gap={8} align="center">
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
              await run(ACTION_REFRESH_USAGE, { deviceId: device.deviceId });
              setRefreshing(false);
            }}
          >
            {t(COPY.refreshDevice)}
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
      {device.agents.length > 0 && (
        <ItemList label={`${device.name} · ${t(COPY.agentsLabel)}`}>
          {device.agents.map((agent) => (
            <AgentRow
              key={agent.kind}
              device={device}
              agent={agent}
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

  const measuring = devices.data?.refreshing === true || usage.data?.refreshing === true;
  // a passive load asked the devices for fresh probes: read their answers once they are in
  useEffect(() => {
    if (!measuring) {
      setPolls(0);
      return;
    }
    if (polls >= POLL_MAX) return;
    const timer = setTimeout(() => {
      setPolls(polls + 1);
      devices.refetch();
      usage.refetch();
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [measuring, polls, devices.refetch, usage.refetch]);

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
