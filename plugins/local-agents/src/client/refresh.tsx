import { Button, Icon, Stack, Text, useLocale, useSizeClass } from "@capybara-hq/plugin-client";
import { useEffect, useRef, useState } from "react";
import { ACTION_REFRESH_USAGE, ACTION_RESCAN } from "../page-types.js";
import { COPY, UI } from "./copy.js";
import { type Device, type Run, running } from "./state.js";

// Roughly the usual 24 polls. Only a change in the device’s own state ends its wait.
const RESTART_WAIT_MS = 110_000;

function useRestartDeadlines(ids: string[] | undefined) {
  const [deadlines, setDeadlines] = useState(new Map<string, number>());
  const [, wake] = useState(0);
  useEffect(() => {
    // A refetch without data is not a change in device state.
    if (!ids) return;
    if (ids.length === deadlines.size && ids.every((id) => deadlines.has(id))) return;
    const until = Date.now() + RESTART_WAIT_MS;
    setDeadlines(new Map(ids.map((id) => [id, deadlines.get(id) ?? until])));
  }, [ids, deadlines]);
  const now = Date.now();
  const next = Math.min(...[...deadlines.values()].filter((end) => end > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => wake((n) => n + 1), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next]);
  const delayed = (id: string) => (deadlines.get(id) ?? Infinity) <= now;
  return { delayed, pending: ids?.some((id) => !delayed(id)) ?? false };
}

const INITIAL_COUNTS = { service: 0, inventory: 0 };

/** A missing first report merits only a few checks. A start or a background
 * probe can take longer. Neither case issues an action. */
export function usePolling(
  active: boolean | undefined,
  brief: boolean,
  refetch: () => void,
  restarting: string[] | undefined,
) {
  const { delayed, pending } = useRestartDeadlines(restarting);
  // A refetch callback can change on every render. Keep the shared timer on schedule.
  const read = useRef(refetch);
  useEffect(() => {
    read.current = refetch;
  }, [refetch]);
  // Keep both budgets until an idle snapshot. Switching phases (including a
  // transient refresh flag) neither spends nor replenishes the other budget.
  const [counts, setCounts] = useState(INITIAL_COUNTS);
  const phase = active || pending ? "service" : "inventory";
  const count = counts[phase];
  const limit = phase === "service" ? 24 : 4;
  const enabled = !!active || brief || pending;
  const idle = !enabled && active !== undefined && restarting !== undefined;
  useEffect(() => {
    if (idle) setCounts(INITIAL_COUNTS);
    if (!enabled) return;
    if (count >= limit && !pending) return;
    const timer = setTimeout(
      () => {
        setCounts((prev) => ({ ...prev, [phase]: count + 1 }));
        read.current();
      },
      count < 3 ? 1500 : 5000,
    );
    return () => clearTimeout(timer);
  }, [enabled, count, limit, pending, idle, phase]);
  return {
    delayed,
    exhausted: enabled && !pending && count >= limit,
    reset: () => setCounts(INITIAL_COUNTS),
  };
}

export function Refresh({ run, d, check = false }: { run: Run; d: Device; check?: boolean }) {
  const { t } = useLocale();
  const compact = useSizeClass() === "compact";
  const [saving, setSaving] = useState(false),
    [error, setError] = useState<string | null>(null);
  if (!running(d)) return null;
  const label = t(check ? UI.check : COPY.refreshDevice);
  return (
    <Stack gap={4}>
      <Button
        variant={check ? "ghost" : "default"}
        aria-label={label}
        title={label}
        loading={saving}
        onClick={async () => {
          setSaving(true);
          setError(
            await run(check ? ACTION_RESCAN : ACTION_REFRESH_USAGE, { deviceId: d.deviceId }),
          );
          setSaving(false);
        }}
      >
        {check && <Icon name="refresh" size={14} />}
        {(!check || !compact) && label}
      </Button>
      {error && <Text tone="fail">{error}</Text>}
    </Stack>
  );
}
