import type {
  ChannelBroker,
  ChannelWebhook,
  ChannelWebhookResult,
  InboundEvent,
} from "@capybara-hq/plugin-sdk";
import { parseBlockActions } from "../actions.js";
import { ephemeral, SLASH_REPLIES } from "../commands.js";
import { eventToInbound } from "../inbound.js";
import { handleSlackWebhook, type SlackEnvelope, type SlashOutcome } from "../webhook.js";
import { toSlackCommand } from "./commands.js";
import { botUserIdOf, lookupProfile, withProfile } from "./profiles.js";
import type { SlackRuntime } from "./schema.js";
import { authority } from "./web-api.js";

/**
 * Socket Mode envelope / webhook payload → inbound event (one parser for both inbound modes, so
 * the same payload yields the same event and dedupe works across a mode switch).
 */
export async function toSlackEvent(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  botUserId: string,
  { type, body }: SlackEnvelope,
  signal: AbortSignal,
): Promise<InboundEvent | null> {
  if (type === "events_api") {
    const cand = eventToInbound(body, botUserId);
    if (!cand) return null;
    if (cand.kind === "directory") return cand.event;
    // The event's own user_profile wins for the name and avatar; users.info adds the time zone
    // and language it lacks
    const looked = await lookupProfile(
      runtime,
      broker,
      cand.event.sender.tenantId,
      cand.userId,
      signal,
    );
    const p = looked || cand.profile ? { ...looked, ...cand.profile } : undefined;
    return { ...cand.event, sender: withProfile(cand.event.sender, p) };
  }
  const a = parseBlockActions(body);
  if (!a) return null;
  const p =
    (await lookupProfile(runtime, broker, a.sender.tenantId, a.sender.externalId, signal)) ??
    (a.username !== undefined ? { displayName: a.username } : undefined);
  return {
    type: "card_action",
    messageId: a.messageId,
    eventId: a.eventId,
    target: a.target,
    sender: withProfile(a.sender, p),
    action: a.action,
  };
}

async function readWebhookCommand(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<SlashOutcome> {
  try {
    return await toSlackCommand(runtime, broker, connectionId, body, signal);
  } catch (e) {
    runtime.log.warn("slack: could not read a webhook slash command; skipping it", {
      connectionId,
      error: e instanceof Error ? e.message : String(e),
    });
    return { event: null, response: ephemeral(SLASH_REPLIES.failed) };
  }
}

async function readWebhookEvent(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  envelope: SlackEnvelope,
  botUserId: string,
  signal: AbortSignal,
): Promise<InboundEvent | null> {
  try {
    return await toSlackEvent(runtime, broker, botUserId, envelope, signal);
  } catch (e) {
    runtime.log.warn("slack: could not read a webhook event; acknowledging and skipping it", {
      connectionId,
      type: envelope.type,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

export async function handleSlackChannelWebhook(
  runtime: SlackRuntime,
  { connectionId, broker, request, signal }: Parameters<ChannelWebhook["handle"]>[0],
): Promise<ChannelWebhookResult> {
  const c = authority(broker);
  return handleSlackWebhook({
    request,
    botUserId: () => botUserIdOf(runtime, connectionId, c, signal),
    command: (body) => readWebhookCommand(runtime, c, connectionId, body, signal),
    toEvent: (envelope, botUserId) =>
      readWebhookEvent(runtime, c, connectionId, envelope, botUserId, signal),
  });
}
