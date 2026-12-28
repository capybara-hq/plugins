import {
  type Channel,
  ChannelSendError,
  type ChannelTarget,
  type ChannelUploadReference,
  isChannelSendError,
} from "@capybara-hq/plugin-sdk";
import { renderSend, renderUpdate, type SlackPost } from "../blocks.js";
import { blocksRejected, toChannelSendError, toUploadSendError } from "../errors.js";
import type { SlackRuntime } from "./schema.js";
import { authority, createSlackWebClient, type SlackWebClient } from "./web-api.js";

/** Group thread_ts: `threadId` is the thread root message id (`<channel>:<ts>`), taking the ts. */
function threadTsOf(target: ChannelTarget): string | undefined {
  if (target.chatType !== "group" || target.threadId === undefined) return undefined;
  const ts = target.threadId.slice(target.threadId.lastIndexOf(":") + 1);
  return /^\d+\.\d+$/.test(ts) ? ts : undefined;
}

/**
 * A model-supplied file name made safe as a Slack file name and title: control and format
 * characters (bidi overrides, zero-width marks) dropped, path separators replaced, at most 255
 * characters; empty → `file`.
 */
export function slackFileName(name: string): string {
  const clean = name
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/[/\\]/g, "_")
    .trim();
  return [...clean].slice(0, 255).join("") || "file";
}

/**
 * The message the completed upload was shared as: `files[0].shares.{public,private}.<channel>[0].ts`.
 * Slack fills `shares` only once sharing is done, so it is often missing; then there is no id.
 */
function sharedMessageTs(answer: unknown, channel: string): string | undefined {
  const file = (answer as { files?: unknown[] } | null)?.files?.[0] as
    | { shares?: Record<string, Record<string, { ts?: unknown }[] | undefined> | undefined> }
    | undefined;
  for (const kind of ["public", "private"]) {
    const ts = file?.shares?.[kind]?.[channel]?.[0]?.ts;
    if (typeof ts === "string" && ts !== "") return ts;
  }
  return undefined;
}

/** Message id `<channel>:<ts>` → channel and ts. */
function parseMessageId(id: string): { channel: string; ts: string } {
  const i = id.lastIndexOf(":");
  const channel = id.slice(0, i);
  const ts = id.slice(i + 1);
  if (i <= 0 || !/^\d+\.\d+$/.test(ts)) {
    throw new ChannelSendError("malformed Slack message id", {
      retryable: false,
      reason: "rejected",
    });
  }
  return { channel, ts };
}

async function postMessage(
  client: SlackWebClient,
  chatId: string,
  threadTs: string | undefined,
  post: SlackPost,
): Promise<{ channel?: string; ts?: string }> {
  try {
    return (await client.apiCall("chat.postMessage", {
      channel: chatId,
      text: post.text,
      ...(post.blocks !== undefined && { blocks: post.blocks }),
      ...(threadTs !== undefined && { thread_ts: threadTs }),
    })) as { channel?: string; ts?: string };
  } catch (e) {
    throw toChannelSendError(e);
  }
}

async function sendPostWithFallback(
  runtime: SlackRuntime,
  client: SlackWebClient,
  chatId: string,
  threadTs: string | undefined,
  post: SlackPost,
): Promise<{ channel?: string; ts?: string }[]> {
  try {
    return [await postMessage(client, chatId, threadTs, post)];
  } catch (e) {
    if (!post.fallback || !blocksRejected(e)) throw e;
    runtime.log.warn("slack: Slack rejected a table block; the table is sent as a list", {
      error: e instanceof Error ? e.message : String(e),
    });
    const sent: { channel?: string; ts?: string }[] = [];
    for (const f of post.fallback) sent.push(await postMessage(client, chatId, threadTs, f));
    return sent;
  }
}

/**
 * Ruling R5: `chat.postMessage` has no idempotency parameter, so `idempotencyKey` is ignored. If a
 * replica dies between this send and the kernel's advance, the resend after recovery shows a
 * second copy of the card; a decision made on the first copy is not reflected back onto it.
 */
export async function sendSlackMessage(
  runtime: SlackRuntime,
  { broker, target, message, signal, locale }: Parameters<Channel["send"]>[0],
): ReturnType<Channel["send"]> {
  const c = authority(broker);
  const client = createSlackWebClient(c, signal, runtime.timeoutMs);
  const threadTs = threadTsOf(target);
  let last: string | undefined;
  for (const p of renderSend(message, locale)) {
    const sent = await sendPostWithFallback(runtime, client, target.chatId, threadTs, p);
    for (const r of sent) {
      if (!r.ts) {
        throw new ChannelSendError("Slack returned no message ts", {
          retryable: false,
          reason: "rejected",
        });
      }
      last = `${r.channel ?? target.chatId}:${r.ts}`;
    }
  }
  if (last === undefined) throw new ChannelSendError("nothing to send", { retryable: false });
  return { messageId: last };
}

/**
 * One file, one message, through Slack's external upload: `files.getUploadURLExternal`, a POST of
 * the bytes to the returned signed URL, `files.completeUploadExternal` into the channel (and
 * thread). `kind` makes no difference (Slack shows images inline either way); `idempotencyKey`
 * is ignored (Ruling R5). The signed URL is a credential: it is sent no token and never appears in
 * an error or a log. No retries here; the kernel retries.
 */
export async function sendSlackFile(
  runtime: SlackRuntime,
  { broker, target, file, signal }: Parameters<NonNullable<Channel["sendFile"]>>[0],
): ReturnType<NonNullable<Channel["sendFile"]>> {
  const c = authority(broker);
  const client = createSlackWebClient(c, signal, runtime.timeoutMs);
  const name = slackFileName(file.name);
  let upload: { upload_url?: unknown; file_id?: unknown };
  try {
    upload = (await client.apiCall("files.getUploadURLExternal", {
      filename: name,
      length: file.data.byteLength,
    })) as typeof upload;
  } catch (e) {
    throw toUploadSendError(e);
  }
  const { upload_url: reference, file_id: id } = upload;
  if (typeof reference !== "string" || reference === "" || typeof id !== "string" || id === "") {
    throw new ChannelSendError("Slack returned no upload URL", {
      retryable: false,
      reason: "rejected",
    });
  }
  try {
    await c.upload(reference as ChannelUploadReference, file.data, signal);
  } catch (error) {
    if (isChannelSendError(error)) throw error;
    throw new ChannelSendError(
      signal.aborted ? "files upload aborted" : "files upload failed (network)",
      { retryable: true },
    );
  }
  const threadTs = threadTsOf(target);
  let done: unknown;
  try {
    done = await client.apiCall("files.completeUploadExternal", {
      files: JSON.stringify([{ id, title: name }]),
      channel_id: target.chatId,
      ...(threadTs !== undefined && { thread_ts: threadTs }),
    });
  } catch (e) {
    throw toUploadSendError(e);
  }
  const ts = sharedMessageTs(done, target.chatId);
  return ts === undefined ? {} : { messageId: `${target.chatId}:${ts}` };
}

async function editMessage(
  client: SlackWebClient,
  channel: string,
  ts: string,
  post: SlackPost,
): Promise<void> {
  try {
    await client.apiCall("chat.update", {
      channel,
      ts,
      text: post.text,
      ...(post.blocks !== undefined && { blocks: post.blocks }),
    });
  } catch (e) {
    throw toChannelSendError(e);
  }
}

export async function updateSlackMessage(
  runtime: SlackRuntime,
  { broker, messageId, message, signal, locale }: Parameters<Channel["update"]>[0],
): ReturnType<Channel["update"]> {
  const p = renderUpdate(message, locale);
  const { channel, ts } = parseMessageId(messageId);
  const c = authority(broker);
  const client = createSlackWebClient(c, signal, runtime.timeoutMs);
  try {
    await editMessage(client, channel, ts, p);
  } catch (e) {
    if (!p.fallback || !blocksRejected(e)) throw e;
    const only = p.fallback.length === 1 ? p.fallback[0] : undefined;
    if (!only) {
      throw new ChannelSendError("message too long for a single Slack message", {
        retryable: false,
        reason: "too_large",
      });
    }
    runtime.log.warn("slack: Slack rejected a table block; the table is sent as a list", {
      error: e instanceof Error ? e.message : String(e),
    });
    await editMessage(client, channel, ts, only);
  }
}
