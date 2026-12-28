import { createHash } from "node:crypto";
import type { ChannelBroker } from "@capybara-hq/plugin-sdk";
import {
  ephemeral,
  escapeSlack,
  parseSlashCommand,
  SLASH_REPLIES,
  slashCommandText,
  typedCommand,
} from "../commands.js";
import { platformErrorCode } from "../errors.js";
import type { SlashOutcome } from "../webhook.js";
import { lookupProfile, withProfile } from "./profiles.js";
import { BOT_DM_CACHE_TTL_SECONDS, COMMAND_ECHO_TTL_SECONDS, type SlackRuntime } from "./schema.js";
import { createSlackWebClient, describeSlackError } from "./web-api.js";

/** Timeout of the Web API calls made before a slash command is acked (Slack wants it in 3 s). */
const COMMAND_CALL_TIMEOUT_MS = 1500;

/**
 * Whether `channelId` is the bot's own DM with `userId` (a slash command also runs in a DM
 * between two people, where the bot cannot reply). `conversations.open` returns the bot's DM;
 * the answer is cached in kv. When the lookup fails the channel is taken as the bot's DM (a
 * wrong guess only makes the reply fail as `target_gone`).
 */
async function isBotDm(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  userId: string,
  channelId: string,
  triggerId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const key = `dm/${connectionId}/${userId}`;
  const hit = await runtime
    .kv()
    ?.get(key)
    .catch(() => null);
  if (hit) return hit === channelId;
  try {
    const s = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_CALL_TIMEOUT_MS)]);
    const r = (await createSlackWebClient(broker, s, runtime.timeoutMs).apiCall(
      "conversations.open",
      { trigger_id: triggerId },
    )) as { channel?: { id?: string } };
    const id = r.channel?.id;
    if (!id) return true;
    await runtime
      .kv()
      ?.set(key, id, { ttlSeconds: BOT_DM_CACHE_TTL_SECONDS })
      .catch(() => {});
    return id === channelId;
  } catch (e) {
    runtime.log.warn("slack: could not look up the bot's DM for a slash command; assuming it is", {
      connectionId,
      error: describeSlackError(e, "conversations.open").message,
    });
    return true;
  }
}

/**
 * Posts the visible echo of a channel slash command (`<@user>: /capybara foo bar`) and returns
 * its ts: the echo is the thread root the kernel replies under, as for an @-mention. A Socket
 * Mode redelivery of the same command (same `trigger_id`) reuses the cached echo.
 */
async function postEcho(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  triggerId: string,
  signal: AbortSignal,
): Promise<{ ts: string } | { error: string }> {
  const hash = createHash("sha256").update(triggerId).digest("hex").slice(0, 32);
  const key = `cmd-echo/${connectionId}/${hash}`;
  const hit = await runtime
    .kv()
    ?.get(key)
    .catch(() => null);
  if (hit) return { ts: hit };
  try {
    const s = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_CALL_TIMEOUT_MS)]);
    const r = (await createSlackWebClient(broker, s, runtime.timeoutMs).apiCall(
      "chat.postMessage",
      { trigger_id: triggerId },
    )) as { ts?: string };
    if (!r.ts) return { error: "no_ts" };
    await runtime
      .kv()
      ?.set(key, r.ts, { ttlSeconds: COMMAND_ECHO_TTL_SECONDS })
      .catch(() => {});
    return { ts: r.ts };
  } catch (e) {
    return { error: platformErrorCode(e) ?? "request_failed" };
  }
}

/**
 * A slash command payload → the inbound message the kernel gets for the same typed text, plus
 * the ack body. DM (the bot's own): the text as a DM message, acked with an ephemeral echo of the
 * command (Slack shows no slash command in the conversation). Channel: a visible echo is posted
 * first and the event is that message, `mentionsBot: true` (as `@bot /foo bar`), so the reply
 * lands in its thread. Anything that cannot be served gets an ephemeral hint and no event.
 */
export async function toSlackCommand(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  body: unknown,
  signal: AbortSignal,
): Promise<SlashOutcome> {
  const cmd = parseSlashCommand(body);
  if (!cmd) return { event: null, response: undefined };
  const text = slashCommandText(cmd.command, cmd.text);
  if (text === null) return { event: null, response: ephemeral(SLASH_REPLIES.usage) };
  const profile = lookupProfile(runtime, broker, cmd.teamId, cmd.userId, signal).then(
    (p) => p ?? (cmd.userName !== undefined ? { displayName: cmd.userName } : undefined),
  );
  const sender = { externalId: cmd.userId, tenantId: cmd.teamId };
  if (cmd.channelId.startsWith("D")) {
    const [own, p] = await Promise.all([
      isBotDm(runtime, broker, connectionId, cmd.userId, cmd.channelId, cmd.triggerId, signal),
      profile,
    ]);
    if (!own) return { event: null, response: ephemeral(SLASH_REPLIES.wrongDm) };
    return {
      event: {
        type: "message",
        messageId: `${cmd.channelId}:cmd-${cmd.triggerId}`,
        target: { chatId: cmd.channelId, chatType: "dm" },
        sender: withProfile(sender, p),
        text,
        mentionsBot: false,
      },
      response: ephemeral(escapeSlack(typedCommand(cmd))),
    };
  }
  const [echo, p] = await Promise.all([
    postEcho(runtime, broker, connectionId, cmd.triggerId, signal),
    profile,
  ]);
  if ("error" in echo) {
    const gone = ["not_in_channel", "channel_not_found", "is_archived"].includes(echo.error);
    if (!gone) {
      runtime.log.warn("slack: could not post a slash command's echo", {
        connectionId,
        error: echo.error,
      });
    }
    return {
      event: null,
      response: ephemeral(gone ? SLASH_REPLIES.notInChannel : SLASH_REPLIES.failed),
    };
  }
  return {
    event: {
      type: "message",
      messageId: `${cmd.channelId}:${echo.ts}`,
      target: { chatId: cmd.channelId, chatType: "group" },
      sender: withProfile(sender, p),
      text,
      mentionsBot: true,
    },
    response: undefined,
  };
}
