import {
  Avatar,
  Badge,
  Button,
  Card,
  CopyCode,
  Icon,
  LinkButton,
  Popover,
  Spinner,
  Stack,
  Text,
  UsageMeter,
  useLocale,
} from "@capybara-hq/plugin-client";
import type { AgentView, Step, UsageWindowView } from "../page-types.js";
import { COPY, effortLabel, TIERS, UI, words } from "./copy.js";
import { canStart, type Entry, type Kind, stamp, startPath, title } from "./state.js";

export function Mark({ kind, name, small = false }: { kind: Kind; name: string; small?: boolean }) {
  return <Avatar name={name} value={{ pluginIcon: kind }} size={small ? 24 : 40} />;
}
export function Tier({ tier }: { tier: AgentView["modes"][number]["tier"] }) {
  const { t } = useLocale();
  return (
    <Badge tone={tier === "full" ? "fail" : tier === "auto" ? "warn" : "default"}>
      {t(TIERS[tier])}
    </Badge>
  );
}
export function Status({ s }: { s: Entry["s"] }) {
  const { t } = useLocale();
  const tone =
    s === "ready"
      ? "ok"
      : s === "signedOut" || s === "missing"
        ? "fail"
        : s === "update" || s === "untested"
          ? "warn"
          : "muted";
  return (
    <Badge wrap>
      <Text variant="small" tone={tone}>
        {s === "checking" ? (
          <Spinner size={12} />
        ) : (
          <Icon name={s === "ready" ? "circle-check" : "circle"} size={12} />
        )}{" "}
        {t(s === "offline" ? COPY.offline : UI[s])}
      </Text>
    </Badge>
  );
}
export function StepBlock({ step }: { step: Step }) {
  const { t } = useLocale();
  return (
    <Stack gap={4}>
      <Text variant="small" tone="muted">
        {t(step.text)}
      </Text>
      {step.command && <CopyCode value={step.command} label={t(COPY.copy)} />}
    </Stack>
  );
}
export function Hint({ entry: { d, a, s } }: { entry: Entry }) {
  const { t, locale } = useLocale();
  if (s === "offline")
    return (
      <Text variant="small" tone="muted">
        {d.lastSeenAt && `${t(UI.seen)} ${stamp(d.lastSeenAt, locale)} · `}
        {t(COPY.offlineMessage)}
      </Text>
    );
  if (!d.step && a.step && s !== "checking") return <StepBlock step={a.step} />;
  if (s === "unknown")
    return (
      <Text variant="small" tone="muted">
        {t(UI.unknownHint)}
      </Text>
    );
  if (s === "untested")
    return (
      <Text variant="small" tone="warn">
        {t(
          a.versionStatus === "newer"
            ? COPY.newer
            : a.versionStatus === "unknown"
              ? COPY.unknownVersion
              : COPY.unverified,
        )}
      </Text>
    );
  return null;
}
function countdown(ms: number, zh: boolean) {
  const minutes = Math.max(1, Math.ceil(ms / 60000)),
    hours = Math.floor(minutes / 60),
    days = Math.floor(hours / 24);
  const part = (n: number, unit: string) => (n ? n + unit : "");
  const value = days
    ? part(days, zh ? "天" : "d") + part(hours % 24, zh ? "小时" : "h")
    : part(hours, zh ? "小时" : "h") + part(minutes % 60, zh ? "分钟" : "m");
  return zh ? `${value}后重置` : `Resets in ${value}`;
}
export function Clock({
  row,
  now,
  detail = false,
}: {
  row: UsageWindowView;
  now: number;
  detail?: boolean;
}) {
  const { t, locale } = useLocale();
  if (!row.resetsAt) return null;
  const label = countdown(Date.parse(row.resetsAt) - now, locale === "zh"),
    time = stamp(row.resetsAt, locale);
  return detail ? (
    <Text variant="small" tone="muted">
      {label} · {time}
    </Text>
  ) : (
    <Popover
      trigger={
        <Button variant="ghost" density="dense">
          <Icon name="clock" size={14} />
          {label}
        </Button>
      }
    >
      <Text variant="small">
        {t(UI.reset)} · {time}
      </Text>
    </Popover>
  );
}
function WindowMeter({
  row,
  now,
  detail = false,
}: {
  row: UsageWindowView;
  now: number;
  detail?: boolean;
}) {
  const { t } = useLocale(),
    p = row.leftPercent;
  return (
    <Stack gap={4}>
      <Stack direction="row" justify="between" align="center" wrap>
        <Stack direction="row" align="baseline" gap={8} wrap>
          <Text variant="h1" as="span" tone={p <= 5 ? "fail" : p <= 20 ? "warn" : "ok"}>
            {p}%
          </Text>
          <Text variant="small" tone="muted">
            {t(words("剩余", "left"))} · {row.label}
          </Text>
        </Stack>
        {detail && <Clock row={row} now={now} detail />}
      </Stack>
      <UsageMeter label={`${t(COPY.remaining)} · ${row.label}`} pct={p} remaining />
    </Stack>
  );
}
export function QuotaDisplay({
  entry: { quota, now },
  detail = false,
}: {
  entry: Entry;
  detail?: boolean;
}) {
  const { t, locale } = useLocale();
  if (!("rows" in quota)) {
    const message = quota.status === "unavailable" ? COPY.usageNotAvailable : COPY[quota.status];
    return (
      <Text variant="small" tone="muted">
        {t(message)}
      </Text>
    );
  }
  const { usage, rows } = quota;
  const visible = detail ? rows : rows.slice(0, 1);
  if (quota.status === "historical") {
    return (
      <Stack gap={4}>
        <Text variant="small" tone="muted">
          {t(COPY.historical)} · {stamp(usage.fetchedAt, locale)}
        </Text>
        {visible.map((row) => (
          <Text key={row.id} variant="small" tone="muted">
            {row.label} · {t(COPY.remaining)} {row.leftPercent}%
          </Text>
        ))}
      </Stack>
    );
  }
  return (
    <>
      {detail && (usage.account || usage.plan) && (
        <Stack direction="row" align="center" wrap>
          {usage.plan && <Badge>{usage.plan}</Badge>}
          <Text variant="small" tone="muted">
            {usage.account}
          </Text>
        </Stack>
      )}
      {visible.map((row) => (
        <WindowMeter key={row.id} row={row} now={now} detail={detail} />
      ))}
      {detail && (
        <Text variant="small" tone="muted">
          {t(UI.fetched)} · {stamp(usage.fetchedAt, locale)}
        </Text>
      )}
    </>
  );
}

export function AgentCard({ entry, open }: { entry: Entry; open: () => void }) {
  const { t } = useLocale(),
    { a, d, s, quota, now } = entry,
    name = title(d, a);
  const mode = a.modes.find((m) => m.id === (a.defaults.mode || a.defaultMode)),
    model = a.models.find((m) => m.id === a.defaults.model)?.label || a.defaults.model;
  const first = quota.status === "current" ? quota.rows[0] : undefined,
    start = a.showInPicker && canStart(s);
  return (
    <Card action={{ label: `${t(UI.details)} · ${name}`, onSelect: open }}>
      <Stack gap={12}>
        <Stack direction="row" gap={4} justify="between" align="center">
          <Stack direction="row" gap={12} align="center">
            <Mark kind={a.kind} name={name} />
            <Stack gap={4}>
              <Text variant="h2" as="h3">
                {a.label}
                <Text tone="muted"> · {d.name}</Text>
              </Text>
              <Stack direction="row" gap={8} align="center" wrap>
                {a.version && (
                  <Text variant="small" tone="muted">
                    v{a.version}
                  </Text>
                )}
                <Status s={s} />
              </Stack>
            </Stack>
          </Stack>
          <Icon name="chevron-right" />
        </Stack>
        <Stack direction="row" align="center" gap={8} wrap>
          <Text>
            {[model || t(UI.other), a.defaults.effort && t(effortLabel(a.defaults.effort))]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          {mode && (
            <>
              {t(mode.label).toLowerCase() !== t(TIERS[mode.tier]).toLowerCase() && (
                <Text tone="muted" variant="small">
                  {t(mode.label)}
                </Text>
              )}
              <Tier tier={mode.tier} />
            </>
          )}
        </Stack>
        {a.defaultModelUnavailable && (
          <Text tone="warn" variant="small">
            {t(UI.invalid)}
          </Text>
        )}
        <Hint entry={entry} />
        <QuotaDisplay entry={entry} />
        <Stack direction="row" align="center" gap={4} justify="between" wrap>
          {first && <Clock row={first} now={now} />}
          {start && (
            <LinkButton href={startPath(d, a)}>
              <Icon name="square-pen" size={14} />
              {t(UI.start)}
            </LinkButton>
          )}
          {!a.showInPicker && (
            <Text variant="small" tone="muted">
              {t(UI.hidden)} · {t(UI.restore)}
            </Text>
          )}
        </Stack>
      </Stack>
    </Card>
  );
}
