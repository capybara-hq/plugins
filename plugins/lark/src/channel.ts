import { createHash } from "node:crypto";
import {
  type Channel,
  type ChannelBroker,
  ChannelSendError,
  type ChannelTarget,
  type ExtensionContext,
  type InboundEvent,
  type Logger,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { type ChatKind, parseCardAction } from "./actions.js";
import { type ChannelApp, createLarkApi } from "./api.js";
import { checkSize, renderSend, renderUpdate } from "./cards.js";
import { LarkAppId } from "./config.js";
import { describeError, toChannelSendError } from "./errors.js";
import { eventToInbound } from "./inbound.js";
import { assertSameApp, tenantKeyOf } from "./tenant.js";

import { handleLarkWebhook } from "./webhook.js";

/**
 * 渠道连接配置：自建应用的 App ID 与 App Secret（开发者后台「凭证与基础信息」）。Secret 走密钥存储。
 * 部署配了网页登录时，同一租户的机器人必须用登录的那个应用（`open_id` 按应用区分），verify 会核对。
 */
export const LarkConnection = z.object({
  appId: LarkAppId,
  appSecret: secret(z.string().min(1)),
  /**
   * Webhook inbound mode only (developer console → Events & Callbacks → Encryption Strategy).
   * With `encryptKey` requests must be encrypted and signed; without it, only plaintext requests
   * carrying a matching `verificationToken` are accepted; with neither, every webhook request is
   * rejected with 401.
   */
  encryptKey: secret(z.string().min(1).optional()),
  verificationToken: secret(z.string().min(1).optional()),
});

export interface LarkChannelOptions {
  /** 开放平台根地址（默认 https://open.larksuite.com；测试指向假 Lark）。 */
  apiUrl: string;
  fetch: ExtensionContext["net"]["fetch"];
  log: Logger;
  /** 部署级网页登录的应用（配了时 verify 核对同一租户的机器人用的是同一个应用）。 */
  loginAppId?: string;
  /** 单次 OpenAPI 请求超时（默认 15 秒）。 */
  requestTimeoutMs?: number;
  /**
   * Plugin kv (`ctx.kv`) for the per-connection bot open_id cache used by webhook mode. Without it
   * every webhook message event calls the bot info API.
   */
  kv?: ExtensionContext["kv"];
}

/** TTL of the cached bot open_id (webhook mode), in seconds. */
export const BOT_OPEN_ID_CACHE_TTL_SECONDS = 3600;

/**
 * 同一条消息两次编辑的最小间隔。更新卡片（PATCH）的频控：单条消息 5 QPS，接口整体每应用每租户
 * 1000 次/分钟、50 次/秒（https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch 、
 * https://open.larksuite.com/document/ukTMukTMukTM/uUzN04SN3QjL1cDN ，2026-10-20 查阅）。真正的约束是整体的
 * 1000 次/分钟：一条流式草稿 1.5 秒一次约 40 次/分钟，约 25 个会话同时流式也不超限；更多并发时由限流
 * （99991400 → 内核按 `x-ogw-ratelimit-reset` 退避）兜底。PATCH 没有每条消息的总次数上限（文本消息的
 * 「编辑消息」才有 20 次上限，本插件不用它）；若某次更新被拒（如超过 14 天 230031、消息已撤回 230011），
 * 映射为不可重试的 `rejected`，内核改为把完整文本作为新消息发送。
 */
export const MIN_EDIT_INTERVAL_MS = 1500;

/** 用户资料的进程内缓存：纯性能缓存（不是共享状态），每个渠道实例最多 1000 项、10 分钟过期。 */
const PROFILE_TTL_MS = 10 * 60_000;
const PROFILE_CACHE_MAX = 1000;
/**
 * 查资料的超时：长连接要求 3 秒内处理完（卡片回调同样 3 秒内响应），资料查不到就不带
 * （https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/use-websocket ）。
 */
const PROFILE_TIMEOUT_MS = 1000;

interface Profile {
  displayName?: string;
  avatarUrl?: string;
}

const MESSAGE_ID = /^om_[A-Za-z0-9_-]+$/;
const chatKind = (t: ChannelTarget): ChatKind => (t.chatType === "dm" ? "d" : "g");
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Lark `file_type` from the (lower-cased) extension; anything else is `stream`. */
function larkFileType(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  switch (ext) {
    case "pdf":
    case "mp4":
    case "opus":
      return ext;
    case "doc":
    case "docx":
      return "doc";
    case "xls":
    case "xlsx":
      return "xls";
    case "ppt":
    case "pptx":
      return "ppt";
    default:
      return "stream";
  }
}

/** The model controls the name: drop path parts and control characters, cap the length. */
function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = [...base]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c > 0x1f && c !== 0x7f;
    })
    .join("")
    .trim()
    .slice(0, 200);
  return clean === "" || clean === "." || clean === ".." ? "file" : clean;
}

export function createLarkChannel(opts: LarkChannelOptions): Channel {
  const { log } = opts;
  const api = createLarkApi({
    baseUrl: opts.apiUrl,
    fetch: opts.fetch,
    timeoutMs: opts.requestTimeoutMs ?? 15_000,
  });
  const creds = (config: unknown, broker?: ChannelBroker): ChannelApp => {
    if (!broker?.credentialPresent.appSecret) throw new Error("Lark requires a channel broker");
    return { appId: LarkAppId.parse((config as { appId?: unknown }).appId), broker };
  };
  const botInfo = async (c: ChannelApp, signal: AbortSignal) => {
    const r = await api.call<{ bot?: { open_id?: unknown; app_name?: unknown } }>(
      c,
      "/open-apis/bot/v3/info",
      { signal },
    );
    const openId = typeof r.bot?.open_id === "string" ? r.bot.open_id : "";
    if (openId === "")
      throw new Error("Lark bot info returned no open_id (is the bot ability enabled?)");
    return {
      openId,
      name: typeof r.bot?.app_name === "string" && r.bot.app_name !== "" ? r.bot.app_name : openId,
    };
  };

  const profiles = new Map<string, { at: number; profile: Profile | undefined }>();
  const lookupProfile = async (
    c: ChannelApp,
    scope: string,
    openId: string,
    signal: AbortSignal,
  ): Promise<Profile | undefined> => {
    const key = `${scope}\u0000${openId}`;
    const hit = profiles.get(key);
    if (hit && Date.now() - hit.at < PROFILE_TTL_MS) return hit.profile;
    let profile: Profile | undefined;
    try {
      // https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/get （需要通讯录权限与可见范围）
      const r = await api.call<{
        data?: { user?: { name?: unknown; avatar?: { avatar_72?: unknown } } };
      }>(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
        query: { user_id_type: "open_id" },
        signal,
        timeoutMs: PROFILE_TIMEOUT_MS,
      });
      const u = r.data?.user;
      const displayName = typeof u?.name === "string" && u.name !== "" ? u.name : undefined;
      const avatar = u?.avatar?.avatar_72;
      const avatarUrl = typeof avatar === "string" && avatar !== "" ? avatar : undefined;
      profile =
        displayName !== undefined || avatarUrl !== undefined
          ? {
              ...(displayName !== undefined && { displayName }),
              ...(avatarUrl !== undefined && { avatarUrl }),
            }
          : undefined;
    } catch (e) {
      // 网络 / 超时 / 限流不缓存（下次再试）；平台明确拒绝（没有权限、不在可见范围）缓存为「没有资料」
      const definitive =
        typeof (e as { code?: unknown }).code === "number" &&
        (e as { status: number }).status !== 429;
      if (!definitive) return undefined;
    }
    profiles.delete(key);
    profiles.set(key, { at: Date.now(), profile });
    if (profiles.size > PROFILE_CACHE_MAX) {
      const oldest = profiles.keys().next().value;
      if (oldest !== undefined) profiles.delete(oldest);
    }
    return profile;
  };

  const withProfile = <S extends { externalId: string; tenantId: string }>(
    sender: S,
    p: Profile | undefined,
  ) => ({
    ...sender,
    ...(p?.displayName !== undefined && { displayName: p.displayName }),
    ...(p?.avatarUrl !== undefined && { avatarUrl: p.avatarUrl }),
  });

  /**
   * Long-connection / webhook payload → inbound event (one parser for both inbound modes, so the
   * same payload yields the same event and dedupe works across a mode switch).
   */
  const toEvent = async (
    c: ChannelApp,
    connectionId: string,
    botOpenId: string,
    raw: unknown,
    signal: AbortSignal,
  ): Promise<InboundEvent | null> => {
    const a = parseCardAction(raw);
    if (a) {
      const p = await lookupProfile(c, connectionId, a.sender.externalId, signal);
      return {
        type: "card_action",
        messageId: a.messageId,
        ...(a.eventId !== undefined && { eventId: a.eventId }),
        target: a.target,
        sender: withProfile(a.sender, p),
        action: a.action,
      };
    }
    const cand = eventToInbound(raw, botOpenId);
    if (!cand) return null;
    if (cand.kind === "directory") return cand.event;
    const p = await lookupProfile(c, connectionId, cand.openId, signal);
    return { ...cand.event, sender: withProfile(cand.event.sender, p) };
  };

  /** kv key of a connection's bot open_id; includes a credentials hash so a new app misses. */
  const botKey = (connectionId: string, c: ChannelApp) =>
    `bot-open-id/${connectionId}/${createHash("sha256")
      .update(c.broker.configVersion)
      .digest("hex")
      .slice(0, 16)}`;
  const rememberBot = async (connectionId: string, c: ChannelApp, openId: string) => {
    await opts.kv
      ?.set(botKey(connectionId, c), openId, { ttlSeconds: BOT_OPEN_ID_CACHE_TTL_SECONDS })
      .catch(() => {});
  };
  /** The bot open_id from the kv cache, or the bot info API on a miss (then cached for an hour). */
  const botOpenIdOf = async (connectionId: string, c: ChannelApp, signal: AbortSignal) => {
    const hit = await opts.kv?.get(botKey(connectionId, c)).catch(() => null);
    if (hit) return hit;
    let openId: string;
    try {
      openId = (await botInfo(c, signal)).openId;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Lark bot info returned")) throw e;
      throw describeError(e, "bot info");
    }
    await rememberBot(connectionId, c, openId);
    return openId;
  };

  const uuidFor = (key: string | undefined, i: number) =>
    key === undefined ? undefined : i === 0 ? key : `${key}-${i}`.slice(0, 50);

  return {
    connectionSchema: LarkConnection,
    features: {
      cards: true,
      edit: true,
      threads: true,
      // the run's progress card is drawn natively (cards.ts) and edited in place
      progress: true,
      minEditIntervalMs: MIN_EDIT_INTERVAL_MS,
      files: { maxBytes: 31_457_280, imageMaxBytes: 10_485_760 },
    },

    async verify({ config, broker, signal }) {
      const c = creds(config, broker);
      let bot: { openId: string; name: string };
      try {
        bot = await botInfo(c, signal);
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("Lark bot info returned")) throw e;
        throw describeError(e, "bot info");
      }
      const tenantKey = await tenantKeyOf(api, c, signal);
      await assertSameApp(
        api,
        opts.loginAppId ? { appId: opts.loginAppId, broker: c.broker, login: true } : undefined,
        c.appId,
        tenantKey,
        signal,
      );
      return { botUserId: bot.openId, botName: bot.name, tenantId: tenantKey };
    },

    async connect() {
      // Only the gateway may initiate a reviewed Lark long connection.
      throw new Error("Lark requires the gateway event transport");
    },
    webhook: {
      async handle({ connectionId, config, broker, request, signal }) {
        const c = creds(config, broker);
        return handleLarkWebhook({
          request,
          botOpenId: () => botOpenIdOf(connectionId, c, signal),
          toEvent: async (payload, botOpenId) => {
            try {
              return await toEvent(c, connectionId, botOpenId, payload, signal);
            } catch (e) {
              log.warn("lark: could not read a webhook event; acknowledging and skipping it", {
                connectionId,
                error: errorText(e),
              });
              return null;
            }
          },
        });
      },
    },

    async send({ config, broker, target, message, signal, locale, idempotencyKey }) {
      const c = creds(config, broker);
      const cards = renderSend(message, locale, chatKind(target));
      for (const card of cards) checkSize(card);
      // 群聊话题 id 必须是根消息的 message_id（om_…）；不合法时不悄悄改发到群里顶层
      if (
        target.chatType === "group" &&
        target.threadId !== undefined &&
        !MESSAGE_ID.test(target.threadId)
      ) {
        throw new ChannelSendError("malformed Lark thread id (expected the root message_id om_…)", {
          retryable: false,
          reason: "rejected",
        });
      }
      const root = target.chatType === "group" ? target.threadId : undefined;
      let last: string | undefined;
      for (const [i, card] of cards.entries()) {
        const uuid = uuidFor(idempotencyKey, i);
        const body = {
          msg_type: "interactive",
          content: JSON.stringify(card),
          ...(uuid !== undefined && { uuid }),
        };
        let r: { data?: { message_id?: unknown } };
        try {
          r =
            root !== undefined
              ? await api.call(c, `/open-apis/im/v1/messages/${encodeURIComponent(root)}/reply`, {
                  method: "POST",
                  body: { ...body, reply_in_thread: true },
                  signal,
                })
              : await api.call(c, "/open-apis/im/v1/messages", {
                  method: "POST",
                  query: { receive_id_type: "chat_id" },
                  body: { receive_id: target.chatId, ...body },
                  signal,
                });
        } catch (e) {
          throw toChannelSendError(e);
        }
        const id = r.data?.message_id;
        if (typeof id !== "string" || id === "") {
          throw new ChannelSendError("Lark returned no message_id", {
            retryable: false,
            reason: "rejected",
          });
        }
        last = id;
      }
      if (last === undefined) throw new ChannelSendError("nothing to send", { retryable: false });
      return { messageId: last };
    },

    async sendFile({ config, broker, target, file, signal, idempotencyKey }) {
      const c = creds(config, broker);
      if (
        target.chatType === "group" &&
        target.threadId !== undefined &&
        !MESSAGE_ID.test(target.threadId)
      ) {
        throw new ChannelSendError("malformed Lark thread id (expected the root message_id om_…)", {
          retryable: false,
          reason: "rejected",
        });
      }
      const root = target.chatType === "group" ? target.threadId : undefined;
      const blob = new Blob([file.data as Uint8Array<ArrayBuffer>]);
      const form = new FormData();
      let path: string;
      let msgType: "image" | "file";
      let keyField: "image_key" | "file_key";
      if (file.kind === "image") {
        path = "/open-apis/im/v1/images";
        msgType = "image";
        keyField = "image_key";
        form.set("image_type", "message");
        form.set("image", blob, "image");
      } else {
        path = "/open-apis/im/v1/files";
        msgType = "file";
        keyField = "file_key";
        const name = safeFileName(file.name);
        form.set("file_type", larkFileType(name));
        form.set("file_name", name);
        form.set("file", blob, name);
      }
      let key: unknown;
      try {
        const up = await api.upload<{ data?: Record<string, unknown> }>(c, path, form, { signal });
        key = up.data?.[keyField];
      } catch (e) {
        throw toChannelSendError(e, "upload");
      }
      if (typeof key !== "string" || key === "") {
        throw new ChannelSendError(`Lark upload returned no ${keyField}`, {
          retryable: false,
          reason: "rejected",
        });
      }
      const uuid = uuidFor(idempotencyKey, 0);
      const body = {
        msg_type: msgType,
        content: JSON.stringify({ [keyField]: key }),
        ...(uuid !== undefined && { uuid }),
      };
      let r: { data?: { message_id?: unknown } };
      try {
        r =
          root !== undefined
            ? await api.call(c, `/open-apis/im/v1/messages/${encodeURIComponent(root)}/reply`, {
                method: "POST",
                body: { ...body, reply_in_thread: true },
                signal,
              })
            : await api.call(c, "/open-apis/im/v1/messages", {
                method: "POST",
                query: { receive_id_type: "chat_id" },
                body: { receive_id: target.chatId, ...body },
                signal,
              });
      } catch (e) {
        throw toChannelSendError(e);
      }
      const id = r.data?.message_id;
      if (typeof id !== "string" || id === "") {
        throw new ChannelSendError("Lark returned no message_id", {
          retryable: false,
          reason: "rejected",
        });
      }
      return { messageId: id };
    },

    async update({ config, broker, target, messageId, message, signal, locale }) {
      const card = renderUpdate(message, locale, chatKind(target));
      if (!MESSAGE_ID.test(messageId)) {
        throw new ChannelSendError("malformed Lark message id", {
          retryable: false,
          reason: "rejected",
        });
      }
      const c = creds(config, broker);
      try {
        await api.call(c, `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
          method: "PATCH",
          body: { content: JSON.stringify(card) },
          signal,
        });
      } catch (e) {
        throw toChannelSendError(e);
      }
    },
  };
}
