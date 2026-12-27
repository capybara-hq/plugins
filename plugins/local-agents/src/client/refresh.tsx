import { Button, Icon, Stack, Text, useLocale, useSizeClass } from "@capybara-hq/plugin-client";
import { useEffect, useState } from "react";
import { ACTION_REFRESH_USAGE, ACTION_RESCAN } from "../page-types.js";
import { COPY, UI } from "./copy.js";
import { type Device, type Run, running } from "./state.js";

/** A missing first report merits only a few checks. A start or a background
 * probe can take longer. Neither case issues an action. */
export function usePolling(active: boolean, brief: boolean, refetch: () => void) {
  const [count, setCount] = useState(0);
  const limit = active ? 24 : 4;
  const enabled = active || brief;
  useEffect(() => {
    if (!enabled) {
      setCount(0);
      return;
    }
    if (count >= limit) return;
    const timer = setTimeout(
      () => {
        setCount(count + 1);
        refetch();
      },
      count < 3 ? 1500 : 5000,
    );
    return () => clearTimeout(timer);
  }, [enabled, count, limit, refetch]);
  return { exhausted: enabled && count >= limit, reset: () => setCount(0) };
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
