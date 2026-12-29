import {
  Badge,
  Button,
  Card,
  CopyCode,
  DetailPage,
  EmptyState,
  FormSection,
  ItemList,
  ItemListItem,
  ListPage,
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
import { AgentRow, LaunchNotes, StepBlock } from "./cards.js";
import { COPY, UI, words } from "./copy.js";
import { Detail } from "./detail.js";
import { Refresh, usePolling } from "./refresh.js";
import { DeviceLink, DeviceName, Setup, setupTitle } from "./setup.js";
import { type Device, type Entry, entries, type Run, running, stamp } from "./state.js";

function System({ devices }: { devices: Device[] }) {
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
      <FormSection id="links" title="Capybara">
        <TextLink href="/account/notifications">{t(UI.notifications)}</TextLink>
      </FormSection>
    </DetailPage>
  );
}
/** The local agents page (`org.page` "agents"). The server half is `../page.ts`. */
export function AgentsPage() {
  const page = usePageParams();
  if (page.view === "setup") return <Setup deviceId={page.deviceId ?? ""} />;
  return <Management />;
}

function pageTitle(view: string | undefined) {
  if (view === "settings") return UI.settings;
  if (view === "detail") return COPY.toolDetails;
  return COPY.title;
}

function missingDetail(d: Device | undefined, kind: string | undefined, exhausted: boolean) {
  if (!d) return COPY.deviceMissing;
  if (!d.online) return COPY.offlineMessage;
  if (
    running(d) &&
    d.agents.some((a) => a.kind === kind) &&
    d.agents.every((a) => a.found === null)
  )
    return exhausted ? COPY.timeout : COPY.awaitingTools;
  return COPY.toolMissing;
}

function useDevicePolling(
  all: Device[] | undefined,
  refreshing: boolean | undefined,
  refetch: () => void,
) {
  const waiting = all?.some((d) => d.online && d.setupState === "waiting");
  const awaiting = all?.some((d) => running(d) && d.agents.every((a) => a.found === null));
  const restarting = all
    ?.filter((d) => d.online && d.setupState === "restarting")
    .map((d) => d.deviceId);
  return usePolling(waiting || refreshing, !!awaiting, refetch, restarting);
}

function Management() {
  const { t } = useLocale();
  const action = useAction();
  const devices = usePluginQuery<DevicesResult>(QUERY_DEVICES, {});
  const usage = usePluginQuery<UsageResult>(QUERY_USAGE, {});
  const all = devices.status === "error" ? undefined : devices.data?.devices;
  const polling = useDevicePolling(all, devices.data?.refreshing || usage.data?.refreshing, () => {
    devices.refetch();
    usage.refetch();
  });
  /** Runs an action; a result without `invalidate` is a refusal whose toast is the fix. */
  const run: Run = async (id, payload) => {
    try {
      const out = await action(id, { payload });
      polling.reset();
      return out.invalidate === undefined ? (out.toast ?? t(COPY.actionFailed)) : null;
    } catch {
      return t(COPY.actionFailed);
    }
  };

  const page = usePageParams(),
    navigate = useNavigate(),
    [, tick] = useState(0);
  const now = Date.now();

  const reports = usage.status === "error" ? undefined : usage.data?.usage;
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
  const open = ({ d, a }: Entry) =>
    navigate({ params: { view: "detail", deviceId: d.deviceId, kind: a.kind } });
  const header = { title: t(pageTitle(page.view)) };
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
  if (page.view === "settings") return <System devices={all} />;
  if (page.view === "detail") {
    const entry = cards.find((c) => c.d.deviceId === page.deviceId && c.a.kind === page.kind);
    return entry ? (
      <Detail key={`${entry.d.deviceId}:${entry.a.kind}`} entry={entry} back={back} run={run} />
    ) : (
      <DetailPage header={header}>
        <EmptyState
          text={t(
            missingDetail(
              all.find((d) => d.deviceId === page.deviceId),
              page.kind,
              polling.exhausted,
            ),
          )}
          action={{ label: t(UI.back), variant: "default", onSelect: back }}
        />
      </DetailPage>
    );
  }
  return (
    <ListPage
      header={{
        ...header,
        actions: [
          {
            label: t(UI.settings),
            variant: "primary",
            icon: "settings",
            onSelect: () => navigate({ params: { view: "settings" } }),
          },
        ],
      }}
    >
      <Stack gap={24}>
        {!all.length && (
          <Stack gap={12}>
            <EmptyState size="page" text={t(COPY.noDevices)} hint={t(COPY.noDevicesHint)} />
            <CopyCode
              label={t(COPY.noDevicesHint)}
              value={`capybara-device login --url ${window.location.origin}`}
            />
          </Stack>
        )}

        {all.map((d) => (
          <DeviceGroup
            key={d.deviceId}
            d={d}
            rows={cards.filter((c) => c.d === d)}
            open={open}
            run={run}
            exhausted={
              d.setupState === "restarting" ? polling.delayed(d.deviceId) : polling.exhausted
            }
          />
        ))}
      </Stack>
    </ListPage>
  );
}
function Guidance({ d, exhausted }: { d: Device; exhausted: boolean }) {
  const { t, locale } = useLocale();
  const navigate = useNavigate();
  if (!d.online)
    return (
      <Text variant="small" tone="muted">
        {d.lastSeenAt && `${t(UI.seen)} ${stamp(d.lastSeenAt, locale)} · `}
        {t(COPY.offlineMessage)}
      </Text>
    );
  if (d.setupState === "restarting") {
    if (!exhausted) return <Text>{t(RESTARTING)}</Text>;
    return (
      <Stack gap={8} align="start">
        <Text>{t(COPY.restartDelayed)}</Text>
        <DeviceLink deviceId={d.deviceId} />
      </Stack>
    );
  }
  if (d.setupState === "waiting")
    return <Text>{t(exhausted ? COPY.timeout : COPY.checkingService)}</Text>;
  if (d.setupState === "running") {
    if (d.agents.every((a) => a.found === null))
      return <Text tone="muted">{t(exhausted ? COPY.timeout : COPY.awaitingTools)}</Text>;
    if (!d.agents.some((a) => a.found || a.unavailable))
      return (
        <Text tone="muted">
          {t(
            words(
              "未发现支持的工具。安装后请重新检测。",
              "No supported tools found. Rescan after installing a tool.",
            ),
          )}
        </Text>
      );
    return null;
  }
  return (
    <Stack gap={8} align="start">
      {d.step && <StepBlock step={d.step} />}
      {(d.step?.reviewDevice || d.setupState === "unknown") && <DeviceLink deviceId={d.deviceId} />}
      {(d.setupState === "setup" || d.setupState === "blocked") && (
        <Button onClick={() => navigate({ params: { view: "setup", deviceId: d.deviceId } })}>
          {t(setupTitle)}
        </Button>
      )}
    </Stack>
  );
}

function DeviceGroup({
  d,
  rows,
  open,
  run,
  exhausted,
}: {
  d: Device;
  rows: Entry[];
  open: (entry: Entry) => void;
  run: Run;
  exhausted: boolean;
}) {
  const { t } = useLocale();
  const count = rows.filter((r) => r.a.found).length;
  return (
    <Stack gap={12}>
      <Stack direction="row" justify="between" align="center" gap={8} wrap>
        <DeviceName name={d.name} online={d.online} />
        <Refresh run={run} d={d} check />
      </Stack>
      <Guidance d={d} exhausted={exhausted} />
      <LaunchNotes rows={rows} />
      {rows.length > 0 && (
        <Card>
          <ItemList label={d.name}>
            {rows.map((entry) => (
              <AgentRow key={entry.a.kind} entry={entry} open={() => open(entry)} run={run} />
            ))}
          </ItemList>
        </Card>
      )}
      {count > 0 && running(d) && (
        <Text variant="small" tone="muted">
          {t(
            words(
              `已检测到 ${count} 个工具。点开工具可设置默认模型、权限和可见性。`,
              `${count} ${count === 1 ? "tool" : "tools"} detected. Open details to set the default model, permissions and visibility.`,
            ),
          )}
        </Text>
      )}
    </Stack>
  );
}
