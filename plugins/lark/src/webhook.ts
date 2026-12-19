import type {
  ChannelWebhookRequest,
  ChannelWebhookResponse,
  ChannelWebhookResult,
  InboundEvent,
} from "@capybara-hq/plugin-sdk";

/** Lark's ack: 200 with an empty JSON object (for a card callback: leave the card unchanged). */
export const LARK_WEBHOOK_ACK: ChannelWebhookResponse = {
  status: 200,
  headers: { "content-type": "application/json; charset=utf-8" },
  body: "{}",
};

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** Only the kernel-authenticated, sanitized JSON event enters the plugin. */
export async function handleLarkWebhook(args: {
  request: ChannelWebhookRequest;
  botOpenId: () => Promise<string>;
  toEvent: (payload: Record<string, unknown>, botOpenId: string) => Promise<InboundEvent | null>;
}): Promise<ChannelWebhookResult> {
  const payload = obj(JSON.parse(Buffer.from(args.request.body).toString()));
  if (!payload) return { kind: "reject", status: 400 };
  const needsBot = obj(payload.header)?.event_type === "im.message.receive_v1";
  const bot = needsBot ? await args.botOpenId() : "";
  const event = await args.toEvent(payload, bot);
  return { kind: "events", events: event ? [event] : [], ack: LARK_WEBHOOK_ACK };
}
