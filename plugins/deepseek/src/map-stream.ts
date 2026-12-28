import {
  type ContentBlock,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
  type StopReason,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { toModelError } from "./errors.js";
import { buildRequest, PROVIDER, type ThinkingOpaque, toolCallsDropped } from "./map-request.js";

type ChunkDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta & {
  reasoning_content?: string | null;
};
type RawUsage = OpenAI.CompletionUsage & {
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};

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

function stopReasonOf(finish: string, hasToolCall: boolean): StopReason {
  switch (finish) {
    case "stop":
    case "tool_calls":
      return hasToolCall ? "tool_use" : "end_turn";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** `prompt_tokens` = cache hit + cache miss; the contract wants the three kinds disjoint. */
function usageOf(raw: RawUsage | null): ModelUsage {
  const total = num(raw?.prompt_tokens);
  const hit = num(raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens);
  return {
    inputTokens: Math.max(0, total - hit),
    outputTokens: num(raw?.completion_tokens),
    cacheReadTokens: hit,
    cacheWriteTokens: 0,
  };
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const aborted = () => new ModelError("aborted", "Request aborted");

interface ToolAcc {
  id: string;
  name: string;
  args: string;
  /** tool_call_start has been emitted (the id is then fixed). */
  started: boolean;
}

interface StreamState {
  text: string;
  reasoning: string;
  tools: Map<number, ToolAcc>;
  finish: string | null;
  usage: RawUsage | null;
}

type ToolCallDelta = NonNullable<ChunkDelta["tool_calls"]>[number];

function applyToolCallDelta(tools: Map<number, ToolAcc>, tc: ToolCallDelta): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  const acc = tools.get(tc.index) ?? { id: "", name: "", args: "", started: false };
  // The id is fixed when the call starts (synthesized if absent); an id that arrives after the
  // start is ignored, so message_complete carries the id the start event announced
  if (tc.id && !acc.started) acc.id = tc.id;
  // Name assigned whole: some services repeat it in every delta
  if (tc.function?.name) acc.name = tc.function.name;
  const fragment = tc.function?.arguments;
  if (fragment) acc.args += fragment;
  tools.set(tc.index, acc);
  if (!acc.started) {
    // Start once the name is known (an upstream may send the arguments first); an upstream
    // that never sends an id gets a synthesized one, reused in message_complete
    // No name yet: keep the arguments, start (and flush them) once the name arrives
    if (acc.name === "") return events;
    acc.id = acc.id !== "" ? acc.id : `call_${tc.index}`;
    acc.started = true;
    events.push({ type: "tool_call_start", id: acc.id, name: acc.name });
    if (acc.args !== "") events.push({ type: "tool_call_delta", id: acc.id, input: acc.args });
  } else if (fragment) {
    events.push({ type: "tool_call_delta", id: acc.id, input: fragment });
  }
  return events;
}

function processChoice(
  choice: OpenAI.Chat.ChatCompletionChunk.Choice,
  state: StreamState,
  dropCalls: boolean,
): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  if (choice.index !== 0) return events;
  const delta = (choice.delta ?? {}) as ChunkDelta;
  if (nonEmpty(delta.reasoning_content)) {
    state.reasoning += delta.reasoning_content;
    events.push({ type: "thinking_delta", text: delta.reasoning_content });
  }
  if (nonEmpty(delta.content)) {
    state.text += delta.content;
    events.push({ type: "text_delta", text: delta.content });
  }
  // toolChoice "none" is enforced here, not by the request (toolCallsDropped)
  if (!dropCalls) {
    for (const tc of delta.tool_calls ?? []) {
      events.push(...applyToolCallDelta(state.tools, tc));
    }
  }
  if (choice.finish_reason != null) state.finish = choice.finish_reason;
  return events;
}

async function* finalizeMessage(
  req: ModelRequest,
  state: StreamState,
  signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
  if (state.finish === null) {
    throw new ModelError("network", "DeepSeek: stream ended before finish_reason");
  }
  // The generation was cut short by the service: content is incomplete, retryable.
  if (state.finish === "insufficient_system_resource" || state.finish === "aborted") {
    throw new ModelError("server", `DeepSeek: generation interrupted (${state.finish})`);
  }

  const content: ContentBlock[] = [];
  if (state.reasoning !== "") {
    content.push({
      type: "thinking",
      text: state.reasoning,
      opaque: {
        provider: PROVIDER,
        model: req.model,
        data: { field: "reasoning_content" } satisfies ThinkingOpaque,
      },
    });
  }
  if (state.text !== "") content.push({ type: "text", text: state.text });
  // A truncated (length) reply has incomplete tool arguments: not returned.
  const calls =
    state.finish === "length"
      ? []
      : [...state.tools.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
  for (const [i, c] of calls.entries()) {
    if (c.name === "") {
      throw new ModelError("invalid_request", `Tool call #${i} has no function name`);
    }
    // A call without arguments streamed no fragment: announce its input once, as `{}`
    if (c.args.trim() === "") {
      yield { type: "tool_call_delta", id: c.id, input: "{}" };
      if (signal.aborted) throw aborted();
    }
    content.push({
      type: "tool_call",
      id: c.id,
      name: c.name,
      input: parseArguments(c.args, c.name),
    });
  }
  if (signal.aborted) throw aborted();
  yield {
    type: "message_complete",
    content,
    stopReason: stopReasonOf(state.finish, calls.length > 0),
    usage: usageOf(state.usage),
  };
}

/**
 * One streaming Chat Completions call mapped to model-provider@2 events; ends with exactly one
 * message_complete, errors throw ModelError. Text, reasoning and tool calls are accumulated from the
 * raw chunks (arguments concatenated by index, parsed at the end).
 */
export async function* streamChat(
  client: OpenAI,
  req: ModelRequest,
  signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
  if (signal.aborted) throw aborted();
  let stream: Awaited<ReturnType<typeof open>> | undefined;
  const body = buildRequest(req);
  const dropCalls = toolCallsDropped(req);
  const open = () => client.chat.completions.create(body, { signal });
  try {
    stream = await open();
    const state: StreamState = {
      text: "",
      reasoning: "",
      tools: new Map<number, ToolAcc>(),
      finish: null,
      usage: null,
    };
    for await (const chunk of stream) {
      if (signal.aborted) throw aborted();
      const finishedBefore = state.finish !== null;
      if (chunk.usage != null) state.usage = chunk.usage as RawUsage;
      for (const choice of chunk.choices ?? []) {
        for (const event of processChoice(choice, state, dropCalls)) yield event;
      }
      if (signal.aborted) throw aborted();
      // Stop rule: once finish_reason is in, stop when usage is in; without usage read at most one
      // more chunk (usage normally follows at once), then stop either way. `[DONE]` ends the SDK's
      // iteration; a server that keeps the connection open must not make us wait for the idle timeout.
      if (state.finish !== null && (state.usage !== null || finishedBefore)) break;
    }
    if (signal.aborted) throw aborted();
    yield* finalizeMessage(req, state, signal);
  } catch (e) {
    throw toModelError(e, signal);
  } finally {
    stream?.controller.abort();
  }
}
