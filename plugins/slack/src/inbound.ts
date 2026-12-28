import type { ChannelTarget, InboundEvent } from "@capybara-hq/plugin-sdk";

/**
 * The speaker's profile (display name, avatar, time zone, language), added to `InboundSender` when
 * known. `timeZone` is `users.info` `user.tz` (IANA), `locale` is `user.locale` (BCP 47, needs
 * `include_locale=true`); both are passed as is (the kernel ignores an unknown zone and normalizes
 * the language).
 */
export interface SlackProfile {
  displayName?: string;
  avatarUrl?: string;
  timeZone?: string;
  locale?: string;
}

export type InboundCandidate =
  | {
      kind: "message";
      /** 发言人的 Slack user id（事件里没带资料时调用方按它查 users.info）。 */
      userId: string;
      /** 事件自带的 `user_profile`（有就不用再查）。 */
      profile: SlackProfile | undefined;
      event: Extract<InboundEvent, { type: "message" }>;
    }
  | { kind: "directory"; event: Extract<InboundEvent, { type: "directory_changed" }> };

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

const unescapeSlack = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * 去掉文本里 @ 机器人的部分（`<@UBOT>` 或 `<@UBOT|名字>`）：@ 连同两侧同一行内的空格 / 制表符换成一个空格
 * （@ 在行首或行尾时直接去掉），再去掉首尾空白；换行不动，用户的行结构、缩进（如代码块）保留。
 */
export function stripBotMention(text: string, botUserId: string): string {
  const id = botUserId.replace(/[^A-Za-z0-9]/g, "");
  return text
    .replace(new RegExp(`[ \\t]*<@${id}(\\|[^>]*)?>[ \\t]*`, "g"), (m, _label, at: number, s) => {
      const lineStart = at === 0 || s[at - 1] === "\n";
      const after = s[at + m.length];
      const lineEnd = after === undefined || after === "\n";
      return lineStart || lineEnd ? "" : " ";
    })
    .trim();
}

/** 按文本处理的 subtype：带说明文字的文件分享（只取文字）、同时发到频道的话题回复。其余 subtype 忽略。 */
const TEXT_SUBTYPES: Record<string, true> = { file_share: true, thread_broadcast: true };

const mentions = (text: string, botUserId: string) =>
  new RegExp(`<@${botUserId.replace(/[^A-Za-z0-9]/g, "")}(\\|[^>]*)?>`).test(text);

/** The display name (display_name → real_name → name) and avatar (image_72 → image_48 → image_192) of a profile. */
export function profileOf(p: unknown): Pick<SlackProfile, "displayName" | "avatarUrl"> | undefined {
  const o = obj(p);
  if (!o) return undefined;
  const displayName = str(o.display_name) ?? str(o.real_name) ?? str(o.name);
  const avatarUrl = str(o.image_72) ?? str(o.image_48) ?? str(o.image_192);
  if (displayName === undefined && avatarUrl === undefined) return undefined;
  return {
    ...(displayName !== undefined && { displayName }),
    ...(avatarUrl !== undefined && { avatarUrl }),
  };
}

/**
 * Events API 负载（`events_api` 信封的 payload）→ 入站事件候选。规则：
 * - `message`（`message.im` 私聊；`message.channels` / `message.groups` 群聊）：带 `subtype` 的（编辑
 *   `message_changed`、删除 `message_deleted`、入群等）忽略，只有 `file_share`（取说明文字，附件忽略）与
 *   `thread_broadcast` 按普通文本处理；带 `bot_id`、发言人是机器人自己、没有 user、
 *   去掉 @ 后无文本的一律忽略。群聊里只转发话题回复（`thread_ts` ≠ `ts`）且未 @ 机器人的；@ 机器人的由
 *   `app_mention` 负责（两者消息 id 相同，内核也会去重），频道里未 @ 的顶层消息直接忽略。
 * - `app_mention`：群聊消息，`mentionsBot` 为真；带 `edited`（编辑后补发）的忽略。
 * - `team_join` / `user_change` → `directory_changed`（租户为负载的 `team_id`）。
 * 消息 id = `<频道>:<ts>`；群聊话题回复的 `threadId` = `<频道>:<thread_ts>`（话题根消息的 id），顶层消息不带。
 * 发言人租户依次取 `user_team`（共享频道里的外部成员）、`team`、负载的 `team_id`。文本去掉 @ 机器人并反转义
 * `&amp;` / `&lt;` / `&gt;`。
 */
function isIgnoredMessageEvent(
  e: Record<string, unknown>,
  type: "message" | "app_mention",
): boolean {
  if (e.subtype !== undefined && !(typeof e.subtype === "string" && TEXT_SUBTYPES[e.subtype])) {
    return true;
  }
  if (e.bot_id !== undefined || e.bot_profile !== undefined) return true;
  return type === "app_mention" && e.edited !== undefined;
}

function buildMessageTarget(
  dm: boolean,
  channel: string,
  inThread: boolean,
  threadTs: string | undefined,
): ChannelTarget {
  if (dm) return { chatId: channel, chatType: "dm" };
  return {
    chatId: channel,
    chatType: "group",
    ...(inThread && { threadId: `${channel}:${threadTs}` }),
  };
}

export function eventToInbound(body: unknown, botUserId: string): InboundCandidate | null {
  const b = obj(body);
  const e = obj(b?.event);
  if (!b || !e) return null;
  const teamId = str(b.team_id);
  const type = e.type;

  if (type === "team_join" || type === "user_change") {
    return teamId
      ? { kind: "directory", event: { type: "directory_changed", tenantId: teamId } }
      : null;
  }
  if (type !== "message" && type !== "app_mention") return null;
  if (isIgnoredMessageEvent(e, type)) return null;

  const user = str(e.user);
  const channel = str(e.channel);
  const ts = str(e.ts);
  const tenantId = str(e.user_team) ?? str(e.team) ?? teamId;
  if (!user || !channel || !ts || user === botUserId || !tenantId) return null;

  const raw = typeof e.text === "string" ? e.text : "";
  const mentioned = type === "app_mention" || mentions(raw, botUserId);
  const threadTs = str(e.thread_ts);
  const inThread = threadTs !== undefined && threadTs !== ts;
  const dm = type === "message" ? e.channel_type === "im" : channel.startsWith("D");
  if (!dm && type === "message" && (mentioned || !inThread)) return null;

  const text = unescapeSlack(stripBotMention(raw, botUserId));
  if (text === "") return null;
  return {
    kind: "message",
    userId: user,
    profile: profileOf(e.user_profile),
    event: {
      type: "message",
      messageId: `${channel}:${ts}`,
      target: buildMessageTarget(dm, channel, inThread, threadTs),
      sender: { externalId: user, tenantId },
      text,
      mentionsBot: !dm && mentioned,
    },
  };
}

/**
 * A `users.info` user (called with `include_locale=true`) → profile: the name and avatar of its
 * `profile` (else its `real_name` / `name`), `tz` and `locale`. Undefined when it has none of them.
 */
export function userInfoProfile(u: unknown): SlackProfile | undefined {
  const o = obj(u);
  if (!o) return undefined;
  const base = profileOf(o.profile) ?? profileOf({ real_name: o.real_name, name: o.name });
  const timeZone = str(o.tz);
  const locale = str(o.locale);
  if (base === undefined && timeZone === undefined && locale === undefined) return undefined;
  return {
    ...base,
    ...(timeZone !== undefined && { timeZone }),
    ...(locale !== undefined && { locale }),
  };
}
