import {
  Button,
  Card,
  Checkbox,
  CopyCode,
  Sheet,
  Stack,
  Text,
  useLocale,
} from "@capybara-hq/plugin-client";
import { useState } from "react";
import { INSTALL, TOOLS } from "../guidance.js";
import { ACTION_ADD, type AgentView } from "../page-types.js";
import { Mark, StepBlock } from "./cards.js";
import { COPY, UI } from "./copy.js";
import { busy, type Device, type Kind, type Run } from "./state.js";
export function Supported() {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)}>
        {t(UI.supported)}
      </Button>
      <Sheet open={open} onOpenChange={setOpen} width={480} title={t(UI.supported)}>
        <Stack gap={16}>
          <Text variant="small" tone="muted">
            {t(UI.install)}
          </Text>
          {(Object.keys(TOOLS) as Kind[]).map((k) => {
            const step = INSTALL[k];
            return (
              <Stack gap={8} key={k}>
                <Stack direction="row" align="center">
                  <Mark small name={TOOLS[k]} kind={k} />
                  <Text variant="h3">{TOOLS[k]}</Text>
                </Stack>
                {step.command ? (
                  <CopyCode label={TOOLS[k]} value={step.command} />
                ) : (
                  <Text variant="small" tone="muted">
                    {t(step.text)}
                  </Text>
                )}
              </Stack>
            );
          })}
        </Stack>
      </Sheet>
    </>
  );
}
export type Open = (d: Device, a: AgentView) => void;
export const candidates = (d: Device) =>
  d.online && !busy(d) ? d.agents.filter((a) => a.status === "not_added" && a.found === true) : [];
export function Found({ d, run, open }: { d: Device; run: Run; open: Open }) {
  const { t } = useLocale(),
    [selection, choose] = useState<Kind[]>([]),
    [saving, setSaving] = useState(false),
    [error, setError] = useState<string | null>(null);
  const pool = candidates(d),
    picked = pool.filter((a) => !a.step && selection.includes(a.kind));
  const add = async () => {
    const first = picked[0];
    if (!first || saving) return;
    setSaving(true);
    const result = await run(ACTION_ADD, {
      deviceId: d.deviceId,
      kinds: picked.map((a) => a.kind),
    });
    setSaving(false);
    setError(result);
    if (!result) open(d, first);
  };
  if (!pool.length) return null;
  return (
    <Card>
      <Stack gap={16}>
        <Text icon="cpu" variant="h3">
          {d.name}
        </Text>
        <Stack direction="row" gap={24} wrap>
          {pool.map((a) => (
            <Stack key={a.kind} gap={4}>
              <Stack direction="row" gap={8} align="center">
                <Mark small kind={a.kind} name={a.label} />
                <Checkbox
                  label={[a.label, a.version].filter(Boolean).join(" · ")}
                  checked={picked.includes(a)}
                  disabled={saving || !!a.step}
                  onChange={(on) =>
                    choose((prev) => (on ? [...prev, a.kind] : prev.filter((k) => k !== a.kind)))
                  }
                />
              </Stack>
              {a.step && <StepBlock step={a.step} />}
            </Stack>
          ))}
        </Stack>
        <Stack direction="row" align="center" justify="between" gap={8} wrap>
          <Text tone="muted" variant="small">
            {t(COPY.selection)}
          </Text>
          <Button variant="primary" loading={saving} disabled={!picked.length} onClick={add}>
            {t(COPY.add)}
          </Button>
        </Stack>
        {error && <Text tone="fail">{error}</Text>}
      </Stack>
    </Card>
  );
}
