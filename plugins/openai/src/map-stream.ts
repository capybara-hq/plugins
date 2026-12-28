import {
  type ContentBlock,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type StopReason,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { cacheWriteByTtl } from "./cache.js";
import { kindFromCode, toModelError } from "./errors.js";
import {
  buildRequest,
  type FunctionCallOpaque,
  type MessageOpaque,
  type ModelTraits,
  PROVIDER,
} from "./map-request.js";

type Response = OpenAI.Responses.Response;
type Complete = Extract<ModelStreamEvent, { type: "message_complete" }>;

/** 推理摘要的多个段落之间的分隔（增量与最终文本一致）。 */
const SUMMARY_SEPARATOR = "\n\n";

/** 自己用 JSON.parse 解析 function_call 的参数：非对象或解析失败都是 invalid_request。 */
function parseArguments(raw: string, name: string): Record<string, unknown> {
  const text = raw.trim() === "" ? "{}" : raw;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (cause) {
    throw new ModelError("invalid_request", `Tool call "${name}" has invalid JSON arguments`, {
      cause,
    });
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ModelError("invalid_request", `Tool call "${name}" arguments are not a JSON object`);
  }
  return v as Record<string, unknown>;
}

function stopReasonOf(r: Response, hasToolCall: boolean, hasRefusal: boolean): StopReason {
  if (r.status === "incomplete") {
    switch (r.incomplete_details?.reason) {
      case "max_output_tokens":
        return "max_tokens";
      case "content_filter":
        return "refusal";
      default:
        return "other";
    }
  }
  if (hasToolCall) return "tool_use";
  if (hasRefusal) return "refusal";
  return "end_turn";
}

type OutputItem = Response["output"][number];
type MessageItem = Extract<OutputItem, { type: "message" }>;
type FunctionCallItem = Extract<OutputItem, { type: "function_call" }>;

function mapMessageItem(
  item: MessageItem,
  model: string,
): { block?: ContentBlock; hasRefusal: boolean } {
  let text = "";
  let hasRefusal = false;
  for (const part of item.content) {
    if (part.type === "output_text") text += part.text;
    else if (part.type === "refusal") {
      text += part.refusal;
      hasRefusal = true;
    }
  }
  if (text === "") return { hasRefusal };
  // Messages containing refusal replay as plain text without pretending to be output_text
  if (hasRefusal) return { block: { type: "text", text }, hasRefusal: true };
  // Preserve output item id, phase, and non-completed status for replay after reasoning items
  return {
    hasRefusal: false,
    block: {
      type: "text",
      text,
      opaque: {
        provider: PROVIDER,
        model,
        data: {
          id: item.id,
          ...(item.phase != null ? { phase: item.phase } : {}),
          ...(item.status !== "completed" ? { status: item.status } : {}),
        } satisfies MessageOpaque,
      },
    },
  };
}

function mapFunctionCallItem(item: FunctionCallItem, model: string): ContentBlock | undefined {
  // Truncated (incomplete) tool calls have incomplete arguments; stopReason is already max_tokens
  if (item.status === "incomplete" || item.status === "in_progress") return undefined;
  return {
    type: "tool_call",
    id: item.call_id,
    name: item.name,
    input: parseArguments(item.arguments, item.name),
    ...(item.id !== undefined
      ? {
          opaque: {
            provider: PROVIDER,
            model,
            data: { id: item.id } satisfies FunctionCallOpaque,
          },
        }
      : {}),
  };
}

function mapUsage(u: Response["usage"]): Complete["usage"] {
  const input = u?.input_tokens ?? 0;
  const cached = u?.input_tokens_details?.cached_tokens ?? 0;
  const written = u?.input_tokens_details?.cache_write_tokens ?? 0;
  const split = cacheWriteByTtl(
    (
      u?.input_tokens_details as
        | { cache_write_tokens_details?: Parameters<typeof cacheWriteByTtl>[0] }
        | undefined
    )?.cache_write_tokens_details,
  );
  // A split that does not sum to the written tokens is dropped.
  const byTtl = split?.reduce((n, e) => n + e.tokens, 0) === written ? split : undefined;
  return {
    // OpenAI input_tokens includes cached/written tokens; contract inputTokens is uncached only
    inputTokens: Math.max(0, input - cached - written),
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: written,
    ...(byTtl !== undefined ? { cacheWriteByTtl: byTtl } : {}),
  };
}

/**
 * Maps the final response in a terminal event to message_complete.
 * Tags opaque data with the requested model id (not the dated snapshot name from the response).
 */
export function toComplete(r: Response, model: string): Complete {
  const content: ContentBlock[] = [];
  let hasToolCall = false;
  let hasRefusal = false;
  for (const item of r.output) {
    if (item.type === "reasoning") {
      content.push({
        type: "thinking",
        text: item.summary.map((s) => s.text).join(SUMMARY_SEPARATOR),
        // Preserve raw reasoning item (including encrypted_content) verbatim for replay
        opaque: { provider: PROVIDER, model, data: item },
      });
    } else if (item.type === "message") {
      const mapped = mapMessageItem(item, model);
      if (mapped.hasRefusal) hasRefusal = true;
      if (mapped.block !== undefined) content.push(mapped.block);
    } else if (item.type === "function_call") {
      const block = mapFunctionCallItem(item, model);
      if (block !== undefined) {
        hasToolCall = true;
        content.push(block);
      }
    }
  }
  return {
    type: "message_complete",
    content,
    stopReason: stopReasonOf(r, hasToolCall, hasRefusal),
    usage: mapUsage(r.usage),
  };
}

const aborted = () => new ModelError("aborted", "Request aborted");

type ResponseStreamEvent = OpenAI.Responses.ResponseStreamEvent;

function mapStreamEvent(
  ev: ResponseStreamEvent,
  callIdByItem: Map<string, string>,
  hasFragment: Set<string>,
): { event?: ModelStreamEvent; final?: Response } {
  switch (ev.type) {
    case "response.output_text.delta":
    case "response.refusal.delta":
      return { event: { type: "text_delta", text: ev.delta } };
    case "response.reasoning_summary_part.added":
      return ev.summary_index > 0
        ? { event: { type: "thinking_delta", text: SUMMARY_SEPARATOR } }
        : {};
    case "response.reasoning_summary_text.delta":
      return { event: { type: "thinking_delta", text: ev.delta } };
    case "response.output_item.added":
      // An item without an id cannot be matched to its argument deltas: by design that call
      // does not stream (message_complete still carries it).
      if (ev.item.type === "function_call" && ev.item.id !== undefined) {
        callIdByItem.set(ev.item.id, ev.item.call_id);
        return { event: { type: "tool_call_start", id: ev.item.call_id, name: ev.item.name } };
      }
      return {};
    case "response.function_call_arguments.delta": {
      const id = callIdByItem.get(ev.item_id);
      if (id !== undefined && ev.delta !== "") {
        hasFragment.add(ev.item_id);
        return { event: { type: "tool_call_delta", id, input: ev.delta } };
      }
      return {};
    }
    case "response.output_item.done": {
      const itemId = ev.item.type === "function_call" ? ev.item.id : undefined;
      const id = itemId === undefined ? undefined : callIdByItem.get(itemId);
      if (itemId !== undefined && id !== undefined && !hasFragment.has(itemId)) {
        return { event: { type: "tool_call_delta", id, input: "{}" } };
      }
      return {};
    }
    case "response.completed":
    case "response.incomplete":
      return { final: ev.response };
    case "response.failed": {
      const err = ev.response.error;
      throw new ModelError(
        kindFromCode(err?.code) ?? "server",
        `OpenAI: response failed: ${err?.message ?? "unknown error"}`,
      );
    }
    default:
      return {};
  }
}

/**
 * Starts a streaming Responses call and maps it to model-provider@2 events, ending with
 * exactly one message_complete event or throwing ModelError.
 */
export async function* streamResponses(
  client: OpenAI,
  req: ModelRequest,
  opts: { signal: AbortSignal; traits: ModelTraits; orgId?: string },
): AsyncGenerator<ModelStreamEvent> {
  const { signal } = opts;
  if (signal.aborted) throw aborted();
  const open = () =>
    client.responses.create(
      {
        ...buildRequest(req, opts.traits, opts.orgId !== undefined ? { orgId: opts.orgId } : {}),
        stream: true,
      },
      { signal },
    );
  let stream: Awaited<ReturnType<typeof open>> | undefined;
  try {
    stream = await open();
    let final: Response | null = null;
    // Argument deltas name the output item (item id), not the call: map it to the call_id
    // that message_complete carries.
    const callIdByItem = new Map<string, string>();
    // Item ids whose call has had a non-empty fragment; a call that ends without one (a tool
    // with no arguments) gets a single "{}" so its input JSON is always complete.
    const hasFragment = new Set<string>();
    // Stop reading after the terminal event so an open upstream connection does not hit idle timeout
    for await (const ev of stream) {
      if (signal.aborted) throw aborted();
      const mapped = mapStreamEvent(ev, callIdByItem, hasFragment);
      if (mapped.event !== undefined) yield mapped.event;
      if (mapped.final !== undefined) {
        final = mapped.final;
        break;
      }
      if (signal.aborted) throw aborted();
    }
    if (signal.aborted) throw aborted();
    if (final === null) {
      throw new ModelError("network", "OpenAI stream ended before response.completed");
    }
    yield toComplete(final, req.model);
  } catch (e) {
    throw toModelError(e, signal);
  } finally {
    // Close the underlying connection if the caller stops iterating early
    stream?.controller.abort();
  }
}
