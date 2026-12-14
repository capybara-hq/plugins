import type {
  ChannelWebhookRequest,
  ChannelWebhookResponse,
  ChannelWebhookResult,
  InboundEvent,
  Logger,
} from "@capybara-hq/plugin-sdk";
import { type TelegramApi, TelegramApiError } from "./api.js";
import { type BotIdentity, fetchBotIdentity } from "./inbound.js";
import type { Kv } from "./threads.js";

/** TTL of the cached bot identity (`bot/<bot id>` in plugin kv), in seconds. */
export const BOT_IDENTITY_TTL_SECONDS = 3600;

/** Telegram ignores the body of the answer; a plain 200 confirms the update. */
export const TELEGRAM_WEBHOOK_ACK: ChannelWebhookResponse = { status: 200 };

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The host authenticates the secret header before dispatch. A callback failure
 * propagates so the kernel can withhold the acknowledgement. */
export async function handleTelegramWebhook(a: {
  request: ChannelWebhookRequest;
  toEvent: (update: unknown) => Promise<InboundEvent | null>;
}): Promise<ChannelWebhookResult> {
  let update: unknown;
  try {
    update = JSON.parse(new TextDecoder().decode(a.request.body));
  } catch {
    return { kind: "reject", status: 400 };
  }
  const id = obj(update)?.update_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return { kind: "reject", status: 400 };
  const event = await a.toEvent(update);
  return { kind: "events", events: event ? [event] : [], ack: TELEGRAM_WEBHOOK_ACK };
}

/**
 * The bot identity the parser needs (the @handle to strip, the id replies point at): the kv copy
 * when it is readable, else `getMe` (then cached). kv failures only cost a `getMe`; a `getMe`
 * failure leaves the identity unknown for this update. Do not cache a failed lookup or retry
 * it in the same webhook. Cancellation still stops the delivery.
 */
export async function webhookBotIdentity(
  api: Pick<TelegramApi, "call">,
  kv: Kv | undefined,
  botId: string,
  signal: AbortSignal,
): Promise<BotIdentity | undefined> {
  const key = `bot/${botId}`;
  if (kv) {
    try {
      const raw = await kv.get(key);
      const cached = obj(raw ? JSON.parse(raw) : undefined);
      if (
        typeof cached?.id === "number" &&
        Number.isSafeInteger(cached.id) &&
        typeof cached.username === "string" &&
        cached.username !== ""
      ) {
        return { id: cached.id, username: cached.username };
      }
    } catch {
      // Unreadable or kv down: ask Telegram.
    }
  }
  let bot: BotIdentity;
  try {
    bot = await fetchBotIdentity(api, signal);
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
  if (kv) {
    try {
      await kv.set(key, JSON.stringify(bot), { ttlSeconds: BOT_IDENTITY_TTL_SECONDS });
    } catch {
      // The next request asks Telegram again.
    }
  }
  return bot;
}

/**
 * Stops the client's progress indicator for a callback query update; best-effort. The webhook
 * contract gives no hook after the kernel's `onEvent`, so this runs before the events are handed
 * over (documented trade-off: if the kernel then answers 503 and Telegram redelivers, the spinner
 * already stopped; the redelivery is deduped). Errors are logged without the token.
 */
export async function answerWebhookCallback(
  api: Pick<TelegramApi, "call">,
  update: unknown,
  log: Logger,
  connectionId: string,
  signal: AbortSignal,
): Promise<void> {
  const id = obj(obj(update)?.callback_query)?.id;
  if (typeof id !== "string" || id === "") return;
  try {
    await api.call("answerCallbackQuery", { callback_query_id: id }, signal);
  } catch (e) {
    if (signal.aborted) return; // the kernel gave up on the request; nothing to report
    log.warn("telegram: answerCallbackQuery failed", {
      connectionId,
      error: e instanceof TelegramApiError ? e.message : "unexpected error",
    });
  }
}
