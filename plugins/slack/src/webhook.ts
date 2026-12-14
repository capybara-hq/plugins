import type {
  ChannelWebhookRequest,
  ChannelWebhookResponse,
  ChannelWebhookResult,
  InboundEvent,
} from "@capybara-hq/plugin-sdk";

export interface SlackEnvelope {
  type: "events_api" | "interactive";
  body: unknown;
}

/** A slash command turned into an inbound event (or none) and the ack body (an ephemeral reply). */
export interface SlashOutcome {
  event: InboundEvent | null;
  response: Record<string, unknown> | undefined;
}

/** What a webhook request is, before turning it into events. */
export type SlackWebhookRead =
  | { kind: "reject"; status: 400 | 401 }
  | { kind: "ignore" }
  | { kind: "envelope"; envelope: SlackEnvelope }
  | { kind: "command"; body: Record<string, unknown> };

/** Empty 200: Slack's ack for both events and interactive payloads. */
export const SLACK_WEBHOOK_ACK: ChannelWebhookResponse = {
  status: 200,
  headers: { "content-type": "text/plain; charset=utf-8" },
  body: "",
};

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** A 200 whose JSON body Slack shows (a slash command's ephemeral reply). */
export const slackJsonAck = (body: Record<string, unknown>): ChannelWebhookResponse => ({
  status: 200,
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(body),
});

/** By this point the host has verified the raw signature, handled challenges,
 * removed credentials and normalized forms and interactive payloads to JSON. */
export function readSlackWebhook(request: ChannelWebhookRequest): SlackWebhookRead {
  const text = new TextDecoder().decode(request.body);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "reject", status: 400 };
  }
  const b = obj(parsed);
  if (!b) return { kind: "reject", status: 400 };
  if (b.type === "block_actions")
    return { kind: "envelope", envelope: { type: "interactive", body: b } };
  if (typeof b.command === "string" && !b.type) return { kind: "command", body: b };
  if (b.type === "event_callback") {
    return { kind: "envelope", envelope: { type: "events_api", body: b } };
  }
  return { kind: "ignore" };
}

/**
 * One webhook request → kernel result. `botUserId` is resolved only for a genuine
 * `event_callback` (never before the signature check); `toEvent` is the parser shared with Socket
 * Mode. A failing `botUserId` throws (the kernel answers 500 and Slack retries).
 */
export async function handleSlackWebhook(args: {
  request: ChannelWebhookRequest;
  botUserId: () => Promise<string>;
  toEvent: (envelope: SlackEnvelope, botUserId: string) => Promise<InboundEvent | null>;
  /** A genuine slash command → its event and ack body (see `commands.ts`). */
  command: (body: Record<string, unknown>) => Promise<SlashOutcome>;
}): Promise<ChannelWebhookResult> {
  const r = readSlackWebhook(args.request);
  if (r.kind === "reject") return r;
  if (r.kind === "ignore") return { kind: "events", events: [], ack: SLACK_WEBHOOK_ACK };
  if (r.kind === "command") {
    const { event, response } = await args.command(r.body);
    const ack = response !== undefined ? slackJsonAck(response) : SLACK_WEBHOOK_ACK;
    return event ? { kind: "events", events: [event], ack } : { kind: "respond", response: ack };
  }
  const bot = r.envelope.type === "events_api" ? await args.botUserId() : "";
  const event = await args.toEvent(r.envelope, bot);
  return { kind: "events", events: event ? [event] : [], ack: SLACK_WEBHOOK_ACK };
}
