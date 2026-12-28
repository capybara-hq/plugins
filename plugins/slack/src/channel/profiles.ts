import { createHash } from "node:crypto";
import type { ChannelBroker } from "@capybara-hq/plugin-sdk";
import { platformErrorCode } from "../errors.js";
import { type SlackProfile, userInfoProfile } from "../inbound.js";
import {
  BOT_USER_CACHE_TTL_SECONDS,
  PROFILE_CACHE_TTL_SECONDS,
  type SlackRuntime,
} from "./schema.js";
import { createSlackWebClient, describeSlackError } from "./web-api.js";

/**
 * Timeout of the profile lookup: Slack wants events acked within 3 seconds
 * (https://docs.slack.dev/apis/events-api/), so a slow lookup is dropped and the fields left out.
 */
const PROFILE_TIMEOUT_MS = 1500;

/** kv key of a connection's bot user id; changes with the broker configuration. */
function botUserKey(connectionId: string, broker: ChannelBroker): string {
  const hash = createHash("sha256").update(broker.configVersion).digest("hex").slice(0, 16);
  return `bot-user/${connectionId}/${hash}`;
}

export async function rememberBotUser(
  runtime: SlackRuntime,
  connectionId: string,
  broker: ChannelBroker,
  id: string,
): Promise<void> {
  await runtime
    .kv()
    ?.set(botUserKey(connectionId, broker), id, { ttlSeconds: BOT_USER_CACHE_TTL_SECONDS })
    .catch(() => {});
}

/** The bot user id from the kv cache, or `auth.test` on a miss (then cached for an hour). */
export async function botUserIdOf(
  runtime: SlackRuntime,
  connectionId: string,
  broker: ChannelBroker,
  signal: AbortSignal,
): Promise<string> {
  const hit = await runtime
    .kv()
    ?.get(botUserKey(connectionId, broker))
    .catch(() => null);
  if (hit) return hit;
  let id: string | undefined;
  try {
    const answer = (await createSlackWebClient(broker, signal, runtime.timeoutMs).apiCall(
      "auth.test",
    )) as { user_id?: string };
    id = answer.user_id;
  } catch (e) {
    throw describeSlackError(e, "auth.test");
  }
  if (!id) throw new Error("Slack auth.test returned no bot user");
  await rememberBotUser(runtime, connectionId, broker, id);
  return id;
}

/**
 * The speaker's profile from `users.info` (`include_locale=true`), cached in kv per team and user
 * for {@link PROFILE_CACHE_TTL_SECONDS} (shared by every replica and connection of the team;
 * nothing in process memory). `user_not_found` is cached as an empty profile; any other failure
 * (rate limit, timeout, kv down) leaves the fields out and caches nothing.
 */
export async function lookupProfile(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  teamId: string,
  userId: string,
  signal: AbortSignal,
): Promise<SlackProfile | undefined> {
  const key = `profile/${teamId}/${userId}`;
  const hit = await runtime
    .kv()
    ?.get(key)
    .catch(() => null);
  if (hit) {
    try {
      const cached = JSON.parse(hit) as SlackProfile;
      return Object.keys(cached).length > 0 ? cached : undefined;
    } catch {
      // a malformed entry is looked up again
    }
  }
  let profile: SlackProfile | undefined;
  try {
    const s = AbortSignal.any([signal, AbortSignal.timeout(PROFILE_TIMEOUT_MS)]);
    const r = (await createSlackWebClient(broker, s, runtime.timeoutMs).apiCall("users.info", {
      user: userId,
      include_locale: true,
    })) as { user?: unknown };
    profile = userInfoProfile(r.user);
  } catch (e) {
    if (platformErrorCode(e) !== "user_not_found") return undefined;
  }
  await runtime
    .kv()
    ?.set(key, JSON.stringify(profile ?? {}), { ttlSeconds: PROFILE_CACHE_TTL_SECONDS })
    .catch(() => {});
  return profile;
}

export function withProfile<S extends { externalId: string; tenantId: string }>(
  sender: S,
  p: SlackProfile | undefined,
) {
  return {
    ...sender,
    ...(p?.displayName !== undefined && { displayName: p.displayName }),
    ...(p?.avatarUrl !== undefined && { avatarUrl: p.avatarUrl }),
    ...(p?.timeZone !== undefined && { timeZone: p.timeZone }),
    ...(p?.locale !== undefined && { locale: p.locale }),
  };
}
