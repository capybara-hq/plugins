import {
  Badge,
  Button,
  Card,
  CardGrid,
  CopyCode,
  DetailPage,
  EmptyState,
  Field,
  FormSection,
  ItemList,
  ItemListItem,
  ListPage,
  Select,
  Stack,
  Text,
  TextLink,
  useAction,
  useLocale,
  useNavigate,
  usePageParams,
  usePluginQuery,
} from "@capybara-hq/plugin-client";
import { useEffect, useState } from "react";
import {
  type DevicesResult,
  QUERY_DEVICES,
  QUERY_USAGE,
  RESTARTING,
  type UsageResult,
} from "../page-types.js";
import { candidates, Found, type Open, Supported } from "./add.js";
import { AgentCard, StepBlock } from "./cards.js";
import { COPY, UI, words } from "./copy.js";
import { Detail } from "./detail.js";
import { Refresh } from "./refresh.js";
import { busy, type Device, entries, type Run, stamp } from "./state.js";

const POLL_MS = 5000,
  POLL_MAX = 24;

function DeviceBadge({ d }: { d: Device }) {
  const { t, locale } = useLocale();
  const service = d.restarting
    ? UI.restart
    : d.serviceState === "denied"
      ? words("已拒绝", "Denied")
      : d.starting
        ? words("启动中", "Starting")
        : d.serviceState === "waiting" && !d.step
          ? UI.checkingService
          : busy(d)
            ? UI.waiting
            : d.serviceState === "running"
              ? UI.running
              : null;
  return (
    <Badge wrap>
      <Text variant="small" icon="cpu">
        {d.name} ·{" "}
        <Text variant="small" tone={!d.online ? "muted" : busy(d) ? "warn" : "ok"}>
          {d.online
            ? t(COPY.online) + (service ? ` · ${t(service)}` : "")
            : t(COPY.offline) +
              (d.lastSeenAt ? ` · ${t(UI.seen)} ${stamp(d.lastSeenAt, locale)}` : "")}
        </Text>
      </Text>
    </Badge>
  );
}
function System({ devices, run }: { devices: Device[]; run: Run }) {
  const { t, locale } = useLocale();
  function deviceMeta(d: Device) {
    const lastSeen = !d.online && d.lastSeenAt;
    if (!lastSeen && !d.serviceVersion) return undefined;
    return (
      <>
        {lastSeen && (
          <Text variant="small" tone="muted">
            {t(UI.seen)} {stamp(lastSeen, locale)}
          </Text>
        )}
        {d.serviceVersion && (
          <Text variant="small" tone="muted">
            {t(UI.service)} {d.serviceVersion}
          </Text>
        )}
      </>
    );
  }
  const last = devices
    .flatMap((d) => d.agents.flatMap((a) => (a.checkedAt ? [a.checkedAt] : [])))
    .sort()
    .at(-1);
  return (
    <DetailPage header={{ title: t(UI.settings) }}>
      <FormSection id="devices" title={t(UI.device)} flush>
        <ItemList label={t(UI.device)} inset="flush" empty={t(COPY.noDevices)}>
          {devices.map((d) => (
            <ItemListItem
              key={d.deviceId}
              title={d.name}
              href={`/devices/${encodeURIComponent(d.deviceId)}`}
              marks={<Badge>{t(d.online ? COPY.online : COPY.offline)}</Badge>}
              meta={deviceMeta(d)}
            />
          ))}
        </ItemList>
      </FormSection>
      <FormSection id="detection" title={t(UI.detection)}>
        <Stack gap={8}>
          {last && (
            <Text tone="muted" variant="small">
              {t(UI.checked)} · {stamp(last, locale)}
            </Text>
          )}
          <Refresh run={run} all disabled={!devices.some((d) => d.online)} />
        </Stack>
      </FormSection>
      <FormSection id="links" title="Capybara">
        <TextLink href="/account/notifications">{t(UI.notifications)}</TextLink>
      </FormSection>
    </DetailPage>
  );
}
/** The local agents page (`org.page` "agents"). The server half is `../page.ts`. */
export function AgentsPage() {
  const { t } = useLocale();
  const action = useAction();
  const devices = usePluginQuery<DevicesResult>(QUERY_DEVICES, {});
  const usage = usePluginQuery<UsageResult>(QUERY_USAGE, {});
  const [polls, setPolls] = useState(0);

  const pendingStart = devices.data?.devices.some(
    (d) => d.online && (d.starting || (d.serviceState === "waiting" && !d.step && !d.restarting)),
  );
  const measuring =
    pendingStart || devices.data?.refreshing === true || usage.data?.refreshing === true;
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
      pendingStart && polls < 3 ? 1500 : POLL_MS,
    );
    return () => clearTimeout(timer);
  }, [measuring, pendingStart, polls, devices.refetch, usage.refetch]);

  /** Runs an action; a result without `invalidate` is a refusal whose toast is the fix. */
  const run: Run = async (id, payload) => {
    try {
      const out = await action(id, { payload });
      setPolls(0);
      return out.invalidate === undefined ? (out.toast ?? t(COPY.actionFailed)) : null;
    } catch {
      return t(COPY.actionFailed);
    }
  };

  const page = usePageParams(),
    navigate = useNavigate(),
    [choice, choose] = useState(""),
    [, tick] = useState(0);
  const now = Date.now();
  const all = devices.status === "ready" ? devices.data?.devices : undefined;
  const reports = usage.status === "ready" ? usage.data?.usage : undefined;
  const cards = entries(all ?? [], reports ?? [], now);
  // Keep countdowns moving and wake at exact quota boundaries without polling the device.
  const wakeAt = cards.reduce(
    (next, { quota }) => ("expiresAt" in quota ? Math.min(next, quota.expiresAt) : next),
    now + 30_000,
  );
  useEffect(() => {
    const id = setTimeout(() => tick((n) => n + 1), Math.max(0, wakeAt - Date.now()));
    return () => clearTimeout(id);
  });
  const back = () =>
    navigate({ params: { view: null, deviceId: null, kind: null }, replace: true });
  const open: Open = (d, a) =>
    navigate({ params: { view: "detail", deviceId: d.deviceId, kind: a.kind } });
  const header = { title: t(COPY.title) };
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
  if (!all) return <DetailPage header={header} loading={{ blocks: 2 }} />;
  if (page.view === "settings") return <System devices={all} run={run} />;
  if (page.view === "detail") {
    const entry = cards.find((c) => c.d.deviceId === page.deviceId && c.a.kind === page.kind);
    return entry ? (
      <Detail key={`${entry.d.deviceId}:${entry.a.kind}`} entry={entry} back={back} run={run} />
    ) : (
      <DetailPage header={header}>
        <EmptyState
          text={t(COPY.scanning)}
          action={{ label: t(UI.back), variant: "default", onSelect: back }}
        />
      </DetailPage>
    );
  }
  const adding = page.view === "add",
    selected =
      all.find((d) => d.deviceId === choice) ?? all.find((d) => candidates(d).length) ?? all[0];
  const visible = adding && selected ? [selected] : all;
  const pools = visible.filter((d) => candidates(d).length);
  const notFound = visible.filter(
    (d) =>
      d.online &&
      !busy(d) &&
      !candidates(d).length &&
      !d.agents.some((a) => a.status !== "not_added"),
  );
  const offline = visible.filter((d) => !d.online);
  return (
    <ListPage
      header={
        adding
          ? {
              title: t(UI.add),
              actions: [{ label: t(UI.back), variant: "default", onSelect: back }],
            }
          : {
              ...header,
              count: cards.length || undefined,
              actions: [
                {
                  label: t(UI.settings),
                  variant: "default",
                  icon: "settings",
                  onSelect: () => navigate({ params: { view: "settings" } }),
                },
                {
                  label: t(UI.add),
                  variant: "primary",
                  icon: "plus",
                  disabled: !all.length,
                  onSelect: () => navigate({ params: { view: "add" } }),
                },
              ],
            }
      }
    >
      <Stack gap={24}>
        {adding && selected && (
          <Field label={t(UI.device)}>
            <Select
              value={selected.deviceId}
              options={all.map((d) => ({ label: d.name, value: d.deviceId }))}
              onChange={(e) => choose(e.target.value)}
            />
          </Field>
        )}
        {!all.length && (
          <Stack gap={12}>
            <EmptyState size="page" text={t(COPY.noDevices)} hint={t(COPY.noDevicesHint)} />
            <CopyCode
              label={t(COPY.noDevicesHint)}
              value={`capybara-device login --url ${window.location.origin}`}
            />
          </Stack>
        )}
        {!!visible.length && (
          <Stack direction="row" gap={12} wrap>
            {visible.map((d) => (
              <DeviceBadge key={d.deviceId} d={d} />
            ))}
          </Stack>
        )}
        {measuring && polls >= POLL_MAX && <Text tone="warn">{t(COPY.timeout)}</Text>}
        {visible
          .filter((d) => d.online && busy(d))
          .map((d) => (
            <Card key={d.deviceId}>
              <Stack gap={8}>
                <Text variant="h3">{d.name}</Text>
                {d.restarting ? (
                  <Text>{t(RESTARTING)}</Text>
                ) : d.step ? (
                  <StepBlock step={d.step} />
                ) : (
                  <Text>{t(d.starting ? COPY.starting : COPY.checkingService)}</Text>
                )}
                {d.step?.reviewDevice && !d.restarting && (
                  <TextLink href={`/devices/${encodeURIComponent(d.deviceId)}`}>
                    {t(words("打开设备详情", "Open device details"))}
                  </TextLink>
                )}
                {d.serviceState === "denied" ? (
                  <Refresh d={d} run={run} check />
                ) : (
                  !d.restarting && (
                    <Button
                      onClick={() => {
                        setPolls(0);
                        devices.refetch();
                        usage.refetch();
                      }}
                    >
                      {t(d.starting ? COPY.check : UI.check)}
                    </Button>
                  )
                )}
              </Stack>
            </Card>
          ))}
        {!adding && cards.length > 0 && (
          <CardGrid variant="content" label={t(COPY.title)}>
            {cards.map((entry) => (
              <AgentCard
                key={`${entry.d.deviceId}:${entry.a.kind}`}
                entry={entry}
                open={() => open(entry.d, entry.a)}
              />
            ))}
          </CardGrid>
        )}
        {adding && offline.length > 0 && <Text tone="muted">{t(COPY.offlineMessage)}</Text>}
        {(!!pools.length || !!notFound.length || adding) && (
          <Stack gap={12}>
            <Stack direction="row" justify="between" align="center" wrap>
              {!!pools.length && <Text variant="h2">{t(UI.found)}</Text>}
              <Supported />
            </Stack>
            {pools.map((d) => (
              <Found key={d.deviceId} d={d} open={open} run={run} />
            ))}
            {notFound.map((d) => (
              <Stack key={d.deviceId} gap={8}>
                <Text>
                  {measuring && d.agents.every((a) => a.found === null)
                    ? t(COPY.scanning)
                    : t(
                        words(
                          `${d.name} 上未发现支持的工具`,
                          `No supported tools found on ${d.name}`,
                        ),
                      )}
                </Text>
                <Refresh run={run} d={d} check />
              </Stack>
            ))}
            {adding && selected?.online && !busy(selected) && !notFound.length && !pools.length && (
              <Text>{t(UI.allAdded)}</Text>
            )}
          </Stack>
        )}
        {visible.flatMap((d) =>
          d.online && !busy(d)
            ? d.agents.map((a) =>
                a.status === "not_added" && a.unavailable && a.step ? (
                  <StepBlock key={d.deviceId + a.kind} step={a.step} />
                ) : null,
              )
            : [],
        )}
      </Stack>
    </ListPage>
  );
}
