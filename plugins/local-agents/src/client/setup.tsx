import {
  Button,
  Card,
  DetailPage,
  Stack,
  Text,
  TextLink,
  useAction,
  useLocale,
  useNavigate,
  usePluginQuery,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import { ACTION_SETUP, QUERY_SETUP_STATUS, RESTARTING, type SetupResult } from "../page-types.js";
import { COPY, words } from "./copy.js";
import { usePolling } from "./refresh.js";

export const setupTitle = words("设置本地智能体", "Set up local agents");
const unknown = words(
  "无法确认设备状态。请检查连接和主机服务设置。",
  "Device status unavailable. Check the connection and host service settings.",
);
const messages = {
  setup: words("启动服务并检测工具", "Start the service and detect tools"),
  waiting: COPY.checkingService,
  restarting: RESTARTING,
  blocked: words(
    "服务启动受阻。请检查设备详情后重试。",
    "Startup blocked. Check device details before trying again.",
  ),
  running: words(
    "服务正在运行。工具就绪后，可直接在新会话中选择。",
    "The service is running. Choose a tool in a new chat once it’s ready.",
  ),
  unknown,
};
export function DeviceLink({ deviceId }: { deviceId: string }) {
  const { t } = useLocale();
  return (
    <TextLink href={`/devices/${encodeURIComponent(deviceId)}`}>
      {t(words("打开设备详情", "Open device details"))}
    </TextLink>
  );
}
export function DeviceName({ name, online }: { name: string; online?: boolean | undefined }) {
  const { t } = useLocale();
  return (
    <Stack direction="row" align="center" gap={8} wrap>
      <Text variant="h3" icon="cpu">
        {name}
      </Text>
      {online !== undefined && (
        <Text variant="small" tone={online ? "ok" : "muted"}>
          ● {t(online ? COPY.online : COPY.offline)}
        </Text>
      )}
    </Stack>
  );
}

function BackToList() {
  const { t } = useLocale();
  const navigate = useNavigate();
  return (
    <Button
      onClick={() =>
        navigate({ params: { view: null, deviceId: null, kind: null }, replace: true })
      }
    >
      {t(words("返回列表", "Back to list"))}
    </Button>
  );
}

export function Setup({ deviceId }: { deviceId: string }) {
  const { t } = useLocale();
  const header = { title: t(setupTitle) };
  if (!deviceId.trim())
    return (
      <DetailPage header={header}>
        <Text>{t(unknown)}</Text>
        <BackToList />
      </DetailPage>
    );
  return <DeviceSetup key={deviceId} deviceId={deviceId} />;
}

function DeviceSetup({ deviceId }: { deviceId: string }) {
  const { t } = useLocale();
  const query = usePluginQuery<SetupResult>(QUERY_SETUP_STATUS, { deviceId }, { staleMs: 0 });
  const action = useAction();
  const [starting, start] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const result = query.status === "ready" ? query.data : undefined;
  const name = result?.name;
  const state = name && result ? result.state : "unknown";
  const restarting = state === "restarting" ? [deviceId] : [];
  const polling = usePolling(
    state === "waiting",
    false,
    query.refetch,
    result ? restarting : undefined,
  );
  const delayed = state === "restarting" && polling.delayed(deviceId);
  const header = { title: t(setupTitle) };
  if (query.status === "loading") return <DetailPage header={header} loading={{ blocks: 1 }} />;
  async function setup() {
    start(true);
    setError(null);
    try {
      const out = await action(ACTION_SETUP, { payload: { deviceId } });
      if (!out.invalidate) setError(out.toast ?? t(COPY.actionFailed));
      polling.reset();
    } catch {
      setError(t(COPY.actionFailed));
    } finally {
      start(false);
    }
  }
  return (
    <DetailPage header={header}>
      <Stack gap={12}>
        {name && <DeviceName name={name} online={state === "unknown" ? undefined : true} />}
        <Card>
          <Stack gap={12}>
            <Text variant="h3">{t(delayed ? COPY.restartDelayed : messages[state])}</Text>
            {state === "setup" && (
              <>
                <Text tone="muted">
                  {t(
                    words(
                      "只检测这台设备。工具就绪后，可直接在新会话中选择。",
                      "Only this device will be checked. Choose a tool in a new chat once it’s ready.",
                    ),
                  )}
                </Text>
                <Text tone="muted">
                  {t(
                    words(
                      "如需批准，请先核对设备和服务文件。",
                      "If approval is requested, check the device and service files first.",
                    ),
                  )}
                </Text>
              </>
            )}
            {name && state !== "setup" && state !== "running" && <DeviceLink deviceId={deviceId} />}
            {error && <Text tone="fail">{error}</Text>}
            <Stack direction="row" gap={8} wrap>
              {(state === "setup" || state === "blocked") && (
                <Button variant="primary" loading={starting} onClick={setup}>
                  {t(state === "setup" ? words("启动并检测", "Start and detect") : COPY.retry)}
                </Button>
              )}
              {delayed && <Button onClick={query.refetch}>{t(COPY.latestStatus)}</Button>}
              {(state === "unknown" || (state === "waiting" && polling.exhausted)) && (
                <Button
                  onClick={() => {
                    polling.reset();
                    query.refetch();
                  }}
                >
                  {t(COPY.retry)}
                </Button>
              )}
              <BackToList />
            </Stack>
          </Stack>
        </Card>
      </Stack>
    </DetailPage>
  );
}
