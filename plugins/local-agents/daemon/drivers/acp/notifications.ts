// ACP session/update notification handlers for messages, plans, and tool calls.

import { EXTERNAL_EVENT_LIMITS } from "@capybara-hq/plugin-sdk";
import { headBytes, safeId } from "../../events.js";
import type { DriverEvent } from "../../protocol.js";
import { type Json, obj, str } from "../acp-settings.js";
import { summarize } from "../process.js";
import { activityStatus, DELTA_MAX_CHARS, toolContentText } from "./protocol.js";

export interface MessageBuffer {
  id: string;
  text: string;
  bytes: number;
}

export interface NotificationHost {
  nonce: string;
  titles: Map<string, string>;
  getMessage: () => MessageBuffer | undefined;
  startMessage: () => MessageBuffer;
  flushMessage: () => void;
  isCurrentEpoch: (epoch: number) => boolean;
  reportLimit: () => void;
  note: (title: string) => void;
  pushDelta: (messageId: string, text: string) => void;
  pushActivity: (event: Extract<DriverEvent, { type: "activity" }>) => void;
}

/** A tool call's event id: the process's nonce first (ids may repeat across processes). */
function toolEventId(nonce: string, raw: unknown): string | undefined {
  const id = str(raw);
  return id === undefined ? undefined : safeId(`${nonce}-${id}`, 128);
}

function handleMessageChunk(update: Json, host: NotificationHost): void {
  const content = obj(update.content);
  if (content?.type !== "text") return;
  const message = host.getMessage() ?? host.startMessage();
  const remaining = EXTERNAL_EVENT_LIMITS.textBytes - message.bytes;
  const chunk = str(content.text) ?? "";
  if (!chunk) return;
  if (remaining <= 0) {
    host.reportLimit();
    return;
  }
  const prefix = headBytes(chunk, remaining);
  if (prefix.length !== chunk.length) host.reportLimit();
  message.text += prefix;
  message.bytes =
    prefix.length === chunk.length
      ? message.bytes + Buffer.byteLength(prefix)
      : EXTERNAL_EVENT_LIMITS.textBytes;
  if (message.text.length <= DELTA_MAX_CHARS) {
    host.pushDelta(message.id, message.text);
  }
}

function handleToolCall(update: Json, epoch: number, host: NotificationHost): void {
  host.flushMessage();
  if (!host.isCurrentEpoch(epoch)) return;
  const id = toolEventId(host.nonce, update.toolCallId);
  if (id === undefined) return;
  const title = (str(update.title) ?? str(update.kind) ?? "Tool").slice(0, 200);
  const status = activityStatus(update.status);
  if (status === "running") host.titles.set(id, title);
  else host.titles.delete(id);
  const detail = summarize(update.rawInput, 4000) || toolContentText(update.content).slice(0, 4000);
  host.pushActivity({
    type: "activity",
    activityId: id,
    title,
    ...(detail !== "" && { detail }),
    status,
  });
}

function handleToolCallUpdate(update: Json, host: NotificationHost): void {
  const id = toolEventId(host.nonce, update.toolCallId);
  const status = activityStatus(update.status);
  if (id === undefined) return;
  const title = (str(update.title) ?? host.titles.get(id) ?? "Tool").slice(0, 200);
  if (status === "running") host.titles.set(id, title);
  else host.titles.delete(id);
  const detail = toolContentText(update.content).slice(0, 4000);
  host.pushActivity({
    type: "activity",
    activityId: id,
    title,
    ...(detail !== "" && { detail }),
    status,
  });
}

export function dispatchPromptUpdate(
  update: Json | undefined,
  epoch: number,
  host: NotificationHost,
): void {
  switch (update?.sessionUpdate) {
    case "plan":
      host.note(summarize(update.entries, 1000) || "Plan");
      return;
    case "agent_message_chunk":
      handleMessageChunk(update, host);
      return;
    case "tool_call":
      handleToolCall(update, epoch, host);
      return;
    case "tool_call_update":
      handleToolCallUpdate(update, host);
      return;
    default:
  }
}
