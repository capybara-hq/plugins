import { createHmac, timingSafeEqual } from "node:crypto";

const SLACK_REPLAY_WINDOW_SECONDS = 300;
export function verifySlackSignature(
  h: Readonly<Record<string, string>>,
  body: Uint8Array,
  signingSecret: string,
  nowMs: number,
): boolean {
  const ts = h["x-slack-request-timestamp"];
  const sig = h["x-slack-signature"];
  if (ts === undefined || sig === undefined || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(nowMs / 1000 - Number(ts)) > SLACK_REPLAY_WINDOW_SECONDS) return false;
  const mac = createHmac("sha256", signingSecret).update(`v0:${ts}:`).update(body).digest("hex");
  const want = Buffer.from(`v0=${mac}`);
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}
