import type { Channel } from "@capybara-hq/plugin-sdk";
import { handleSlackChannelWebhook } from "./channel/inbound.js";
import {
  sendSlackFile,
  sendSlackMessage,
  slackFileName,
  updateSlackMessage,
} from "./channel/outbound.js";
import {
  BOT_DM_CACHE_TTL_SECONDS,
  BOT_USER_CACHE_TTL_SECONDS,
  COMMAND_ECHO_TTL_SECONDS,
  MIN_EDIT_INTERVAL_MS,
  PROFILE_CACHE_TTL_SECONDS,
  SLACK_FILE_MAX_BYTES,
  type SlackChannelOptions,
  SlackConnection,
  type SlackRuntime,
  SOCKET_MODE_NEEDS_APP_TOKEN,
} from "./channel/schema.js";
import { connectSlackSocket } from "./channel/socket.js";
import { verifySlackBot } from "./channel/web-api.js";

export {
  BOT_DM_CACHE_TTL_SECONDS,
  BOT_USER_CACHE_TTL_SECONDS,
  COMMAND_ECHO_TTL_SECONDS,
  MIN_EDIT_INTERVAL_MS,
  PROFILE_CACHE_TTL_SECONDS,
  SLACK_FILE_MAX_BYTES,
  type SlackChannelOptions,
  SlackConnection,
  SOCKET_MODE_NEEDS_APP_TOKEN,
  slackFileName,
};

/**
 * The host owns credentials, discovery and heartbeat. Use the iterator to bind slash commands to
 * verified envelopes. Only ack accepted events.
 */
export function createSlackChannel(opts: SlackChannelOptions): Channel {
  const runtime: SlackRuntime = {
    log: opts.log,
    timeoutMs: opts.requestTimeoutMs ?? 15_000,
    reconnectBaseMs: opts.reconnectBaseMs ?? 1000,
    kv: () => opts.kv,
  };

  return {
    connectionSchema: SlackConnection,
    features: {
      cards: true,
      edit: true,
      threads: true,
      // the run's progress card is drawn natively (blocks.ts) and edited in place
      progress: true,
      minEditIntervalMs: MIN_EDIT_INTERVAL_MS,
      files: { maxBytes: SLACK_FILE_MAX_BYTES, imageMaxBytes: SLACK_FILE_MAX_BYTES },
    },
    verify: (args) => verifySlackBot(runtime, args),
    connect: (args) => connectSlackSocket(runtime, args),
    webhook: {
      handle: (args) => handleSlackChannelWebhook(runtime, args),
    },
    send: (args) => sendSlackMessage(runtime, args),
    sendFile: (args) => sendSlackFile(runtime, args),
    update: (args) => updateSlackMessage(runtime, args),
  };
}
