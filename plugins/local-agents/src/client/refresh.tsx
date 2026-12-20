import { Button, Stack, Text, useLocale } from "@capybara-hq/plugin-client";
import { useState } from "react";
import { ACTION_REFRESH_USAGE } from "../page-types.js";
import { COPY, UI } from "./copy.js";
import type { Device, Run } from "./state.js";
export function Refresh({
  run,
  d,
  check = false,
  all = false,
  disabled = false,
}: {
  run: Run;
  d?: Device;
  check?: boolean;
  all?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const [saving, setSaving] = useState(false),
    [error, setError] = useState<string | null>(null);
  return (
    <Stack gap={4}>
      <Button
        variant="default"
        disabled={disabled || d?.online === false || d?.restarting === true}
        loading={saving}
        onClick={async () => {
          setSaving(true);
          setError(await run(ACTION_REFRESH_USAGE, d ? { deviceId: d.deviceId } : {}));
          setSaving(false);
        }}
      >
        {t(all ? UI.all : d && !check ? COPY.refreshDevice : UI.check)}
      </Button>
      {error && <Text tone="fail">{error}</Text>}
    </Stack>
  );
}
