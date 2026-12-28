import { type ExtensionContext, type Logger, secret, ui } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Channel connection config: app-level token (Socket Mode, `connections:write`) and bot token,
 * stored via secret storage. `appToken` is optional in the schema because webhook mode doesn't
 * use it; `connect` (Socket Mode) refuses to start without one. `signingSecret` (Basic
 * Information → Signing Secret) is only needed in webhook inbound mode; without it every webhook
 * request is rejected with 401. The `inboundModes` hints tie each to its mode: forms draw and
 * require it only there, and the kernel refuses a connection whose mode lacks it (core channel
 * inbound mode fields spec).
 */
export const SlackConnection = z.object({
  appToken: ui(
    secret(
      z
        .string()
        .refine((v) => /^xapp-/.test(v), "must be an app-level token starting with xapp-")
        .optional(),
    ),
    {
      label: { zh: "应用令牌", en: "App-level token" },
      help: {
        zh: "xapp-…，Socket Mode 必填（Basic Information → App-Level Tokens，权限 connections:write）。",
        en: "xapp-…, required for Socket Mode (Basic Information → App-Level Tokens, scope connections:write).",
      },
      placeholder: "xapp-…",
      inboundModes: ["long_connection"],
    },
  ),
  botToken: ui(
    secret(z.string().refine((v) => /^xoxb-/.test(v), "must be a bot token starting with xoxb-")),
    {
      label: { zh: "机器人令牌", en: "Bot token" },
      help: {
        zh: "xoxb-…（Install App → Bot User OAuth Token）。",
        en: "xoxb-… (Install App → Bot User OAuth Token).",
      },
      placeholder: "xoxb-…",
    },
  ),
  signingSecret: ui(secret(z.string().min(1).optional()), {
    label: { zh: "签名密钥", en: "Signing secret" },
    help: {
      zh: "Basic Information → App Credentials → Signing Secret，用来校验 Slack 发来的每个请求。",
      en: "Basic Information → App Credentials → Signing Secret; every request from Slack is verified with it.",
    },
    inboundModes: ["webhook"],
  }),
});

export interface SlackChannelOptions {
  log: Logger;
  /** Single Web API request timeout in milliseconds (default 15 s). */
  requestTimeoutMs?: number;
  /** Base reconnect backoff delay in milliseconds (default 1000 ms; smaller in tests). */
  reconnectBaseMs?: number;
  /**
   * Plugin kv (`ctx.kv`) for the caches shared by every replica: the per-connection bot user id
   * (webhook mode), the speakers' `users.info` profiles, the bot's DM per user and slash command
   * echoes. Without it nothing is cached (every event calls `users.info`, every webhook event
   * `auth.test`).
   */
  kv?: ExtensionContext["kv"];
}

/** Internal channel runtime configuration; `kv` stays lazy to preserve getter-backed options. */
export interface SlackRuntime {
  readonly log: Logger;
  readonly timeoutMs: number;
  readonly reconnectBaseMs: number;
  readonly kv: () => ExtensionContext["kv"] | undefined;
}

/** `connect` error for a connection without an app-level token. */
export const SOCKET_MODE_NEEDS_APP_TOKEN =
  "Socket Mode needs an app-level token (xapp-…); set one or switch this connection to webhook mode";

/** TTL of the cached bot user id (webhook mode), in seconds. */
export const BOT_USER_CACHE_TTL_SECONDS = 3600;

/**
 * Minimum interval between two edits of the same message. `chat.update` is Tier 3 (~50/min per
 * workspace, shared by all conversations of the app in that workspace; checked 2026-10-20 against
 * https://docs.slack.dev/reference/methods/chat.update and
 * https://docs.slack.dev/apis/web-api/rate-limits). One streaming draft every 2.5 s is ~24/min so
 * two concurrent streams stay under the limit; heavier concurrency falls back to 429 Retry-After
 * backoff in the kernel.
 */
export const MIN_EDIT_INTERVAL_MS = 2500;

/**
 * TTL of a cached `users.info` profile (name, avatar, time zone, language) per team and user, in
 * seconds: a changed name or zone shows within ten minutes.
 */
export const PROFILE_CACHE_TTL_SECONDS = 600;

/** TTL of the cached bot DM channel per user (the DM channel never changes), in seconds. */
export const BOT_DM_CACHE_TTL_SECONDS = 86_400;

/** TTL of a slash command's echo ts (a Socket Mode redelivery reuses it), in seconds. */
export const COMMAND_ECHO_TTL_SECONDS = 3600;

/** Slack's file size limit for uploads (1 GB, https://docs.slack.dev/messaging/working-with-files). */
export const SLACK_FILE_MAX_BYTES = 1_073_741_824;
