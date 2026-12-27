import {
  Avatar,
  Badge,
  Button,
  CopyCode,
  Icon,
  ItemListItem,
  LinkButton,
  Stack,
  Text,
  UsageMeter,
  useLocale,
  useSizeClass,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import {
  ACTION_SET_SHOW_IN_PICKER,
  type AgentView,
  type Step,
  type UsageWindowView,
} from "../page-types.js";
import { COPY, TIERS, UI, words } from "./copy.js";
import { canStart, type Entry, key, type Run, stamp, startPath, title } from "./state.js";

export function Tier({ tier }: { tier: AgentView["modes"][number]["tier"] }) {
  const { t } = useLocale();
  const tone = tier === "full" ? "fail" : "default";
  if (tier === "auto") return <Badge tone="warn">{t(TIERS[tier])}</Badge>;
  return <Badge tone={tone}>{t(TIERS[tier])}</Badge>;
}
export function Status({ s }: { s: Entry["s"] }) {
  const { t } = useLocale();
  return <Badge wrap>{t(s === "offline" ? COPY.offline : UI[s])}</Badge>;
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
  if (s === "untested") {
    const other = a.versionStatus === "unknown" ? COPY.unknownVersion : COPY.unverified;
    return (
      <Text variant="small" tone="warn">
        {t(a.versionStatus === "newer" ? COPY.newer : other)}
      </Text>
    );
  }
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
function windowLabel(row: UsageWindowView, locale: string) {
  if (locale !== "zh") return row.label;
  switch (row.id) {
    case "weekly":
      return "本周";
    case "weekly-opus":
      return "本周 (Opus)";
    case "weekly-sonnet":
      return "本周 (Sonnet)";
    case "5h":
      return "5 小时";
    default:
      return row.label;
  }
}

function WindowMeter({ row, now }: { row: UsageWindowView; now: number }) {
  const { t, locale } = useLocale(),
    p = row.leftPercent,
    tone = p <= 20 ? "warn" : "ok";
  return (
    <Stack gap={4}>
      <Stack direction="row" justify="between" align="center" wrap>
        <Stack direction="row" align="baseline" gap={8} wrap>
          <Text variant="h1" as="span" tone={p <= 5 ? "fail" : tone}>
            {p}%
          </Text>
          <Text variant="small" tone="muted">
            {t(words("剩余", "left"))} · {windowLabel(row, locale)}
          </Text>
        </Stack>
        {row.resetsAt && (
          <Text variant="small" tone="muted">
            {countdown(Date.parse(row.resetsAt) - now, locale === "zh")} ·{" "}
            {stamp(row.resetsAt, locale)}
          </Text>
        )}
      </Stack>
      <UsageMeter label={`${t(COPY.remaining)} · ${windowLabel(row, locale)}`} pct={p} remaining />
    </Stack>
  );
}
export function QuotaDisplay({ entry: { quota, now } }: { entry: Entry }) {
  const { t, locale } = useLocale();
  if (!("rows" in quota)) {
    const why = {
      format: words("尚未验证此工具的额度格式。", "The tool’s quota format has not been verified."),
      login: words("此账号未报告额度。", "No quota reported for this account."),
      other: COPY.unsupported,
    };
    const fallback = quota.status === "pending" ? COPY.pending : COPY.usageNotAvailable;
    const message = quota.status === "unsupported" ? why[quota.reason] : fallback;
    return (
      <Text variant="small" tone="muted">
        {t(message)}
      </Text>
    );
  }
  const { usage, rows } = quota;

  if (quota.status === "historical") {
    return (
      <Stack gap={4}>
        <Text variant="small" tone="muted">
          {t(COPY.historical)} · {stamp(usage.fetchedAt, locale)}
        </Text>
        {rows.map((row) => (
          <Text key={row.id} variant="small" tone="muted">
            {windowLabel(row, locale)} · {t(COPY.remaining)} {row.leftPercent}%
          </Text>
        ))}
      </Stack>
    );
  }
  return (
    <>
      {(usage.account || usage.plan) && (
        <Stack direction="row" align="center" wrap>
          {usage.plan && <Badge>{usage.plan}</Badge>}
          <Text variant="small" tone="muted">
            {usage.account}
          </Text>
        </Stack>
      )}
      {rows.map((row) => (
        <WindowMeter key={row.id} row={row} now={now} />
      ))}
      <Text variant="small" tone="muted">
        {t(UI.fetched)} · {stamp(usage.fetchedAt, locale)}
      </Text>
    </>
  );
}

export function LaunchNotes({ rows }: { rows: Entry[] }) {
  const { t, locale } = useLocale();
  const ready = rows.filter(({ a, s }) => a.showInPicker && canStart(s));
  const labels = (entries: Entry[]) =>
    entries.map(({ a }) => a.label.replace(/ CLI$/, "")).join(locale === "zh" ? "、" : ", ");
  const versions = labels(ready.filter(({ s }) => s === "untested"));
  const login = labels(ready.filter(({ a }) => a.loggedIn === null || a.loginHint));
  if (!versions && !login) return null;
  const notes = [
    versions && t(words(`${versions} 版本未验证`, `Unverified versions (${versions})`)),
    login && t(words(`${login} 登录待确认`, `Sign-in unknown (${login})`)),
  ];
  return (
    <Text tone="muted" variant="small">
      {notes.filter(Boolean).join(" · ")}
    </Text>
  );
}

function caption({ a, s }: Entry, compact: boolean) {
  if (!a.showInPicker) return UI.hidden;
  if (s === "signedOut" || s === "update" || s === "missing") return UI[s];
  const mode = a.modes.find((m) => m.id === (a.defaults.mode || a.defaultMode));
  if (mode?.requiresOwnerReview) return TIERS[mode.tier];
  return mode?.label ?? (compact ? words("默认", "Default") : words("默认模式", "Default mode"));
}

function Summary({ entry }: { entry: Entry }) {
  const { quota } = entry;
  const { locale, t } = useLocale();
  if (!("rows" in quota)) return null;
  const row = quota.rows[0];
  if (!row) return null;
  const label = (window: UsageWindowView) =>
    `${windowLabel(window, locale)}${t(words("剩余", " left"))} ${window.leftPercent}%`;
  if (quota.status === "historical")
    return (
      <Stack gap={0}>
        <Text variant="small" tone="muted">
          {t(COPY.historical)} · {stamp(quota.usage.fetchedAt, locale)}
        </Text>
        <Text variant="small" tone="muted">
          {label(row)}
        </Text>
      </Stack>
    );
  return (
    <UsageMeter
      label={`${entry.a.label} · ${label(row)}`}
      pct={row.leftPercent}
      remaining
      ringDetails={
        <Stack gap={8}>
          {quota.rows.map((window) => (
            <Stack key={window.id} gap={0}>
              <Text variant="small">{label(window)}</Text>
              {window.resetsAt && (
                <Text variant="micro" tone="muted">
                  {countdown(Date.parse(window.resetsAt) - entry.now, locale === "zh")} ·{" "}
                  {stamp(window.resetsAt, locale)}
                </Text>
              )}
            </Stack>
          ))}
        </Stack>
      }
    />
  );
}

type RowProps = { entry: Entry; open: () => void; run: Run };
function QuickAction({ entry: { a, d, s }, open, run }: RowProps) {
  const { t } = useLocale();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!a.showInPicker)
    return (
      <Stack gap={4}>
        <Button
          loading={saving}
          onClick={async () => {
            setSaving(true);
            setError(await run(ACTION_SET_SHOW_IN_PICKER, { ...key(d, a), showInPicker: true }));
            setSaving(false);
          }}
        >
          {t(UI.restore)}
        </Button>
        {error && (
          <Text tone="fail" variant="small">
            {error}
          </Text>
        )}
      </Stack>
    );
  if (canStart(s)) return <LinkButton href={startPath(d, a)}>{t(UI.start)}</LinkButton>;
  if (a.step && d.setupState === "running")
    return <Button onClick={open}>{t(words("查看步骤", "View steps"))}</Button>;
  return null;
}

export function AgentRow(props: RowProps) {
  const { entry, open } = props;
  const { a, d, s } = entry;
  const { t } = useLocale();
  const compact = useSizeClass() === "compact";
  const inlineHistory = compact && entry.quota.status === "historical";
  const warn = a.showInPicker && (s === "signedOut" || s === "update" || s === "missing");
  const details = `${t(UI.details)} · ${title(d, a)}`;
  // ItemListItem's title only accepts a string. Keep the icon and both lines
  // together in its marks slot so actions stay centred beside them.
  return (
    <ItemListItem
      title=""
      marks={
        <Stack direction="row" gap={compact ? 8 : 12} align="center">
          <Avatar name={a.label} value={{ pluginIcon: a.kind }} shape="square" size={28} />
          <Stack gap={0}>
            <Text variant="h3">{a.label.replace(/ CLI$/, "")}</Text>
            <Text tone={warn ? "warn" : "muted"} variant="small">
              {t(caption(entry, compact))}
            </Text>
            {inlineHistory && <Summary entry={entry} />}
          </Stack>
        </Stack>
      }
      actions={
        <Stack direction="row" align="center" gap={compact ? 0 : 8}>
          {!inlineHistory && <Summary entry={entry} />}
          <QuickAction {...props} />
          <Button variant="ghost" aria-label={details} title={details} onClick={open}>
            <Icon name="chevron-right" size={16} />
          </Button>
        </Stack>
      }
    />
  );
}
