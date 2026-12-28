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
import { buildRequest, PROVIDER, type ThinkingOpaque } from "./map-request.js";

/** Stream delta: Ark's thinking fields are not in the SDK types. */
type ChunkDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta & {
  reasoning_content?: string | null;
  encrypted_content?: string | null;
};

type RawUsage = OpenAI.CompletionUsage & {
  prompt_tokens_details?: { cached_tokens?: number };
};

/** Tool arguments parsed here: invalid JSON or a non-object is invalid_request. */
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

/** `prompt_tokens` includes `cached_tokens`; the contract wants the kinds disjoint. No cache write. */
function usageOf(raw: RawUsage | null): ModelUsage {
  const total = num(raw?.prompt_tokens);
  const cached = num(raw?.prompt_tokens_details?.cached_tokens);
  return {
    inputTokens: Math.max(0, total - cached),
    outputTokens: num(raw?.completion_tokens),
    cacheReadTokens: cached,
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
  encrypted: string;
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
): ModelStreamEvent[] {
  if (choice.index !== 0) return [];
  const events: ModelStreamEvent[] = [];
  const delta = (choice.delta ?? {}) as ChunkDelta;
  if (nonEmpty(delta.reasoning_content)) {
    state.reasoning += delta.reasoning_content;
    events.push({ type: "thinking_delta", text: delta.reasoning_content });
  }
  // Sent once live; concatenated in case a server splits it
  if (nonEmpty(delta.encrypted_content)) state.encrypted += delta.encrypted_content;
  if (nonEmpty(delta.content)) {
    state.text += delta.content;
    events.push({ type: "text_delta", text: delta.content });
  }
  for (const tc of delta.tool_calls ?? []) {
    events.push(...applyToolCallDelta(state.tools, tc));
  }
  if (choice.finish_reason != null) state.finish = choice.finish_reason;
  return events;
}

function buildTextAndThinkingContent(model: string, state: StreamState): ContentBlock[] {
  const content: ContentBlock[] = [];
  // An encrypted_content without reasoning text still needs a block to travel back in
  if (state.reasoning !== "" || state.encrypted !== "") {
    const data: ThinkingOpaque = {
      field: "reasoning_content",
      ...(state.encrypted !== "" ? { encrypted_content: state.encrypted } : {}),
    };
    content.push({
      type: "thinking",
      text: state.reasoning,
      opaque: { provider: PROVIDER, model, data },
    });
  }
  if (state.text !== "") content.push({ type: "text", text: state.text });
  return content;
}

function* emitAndBuildToolCalls(
  calls: ToolAcc[],
  content: ContentBlock[],
  signal: AbortSignal,
): Generator<ModelStreamEvent> {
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
}

/**
 * One streaming Chat Completions call mapped to model-provider@2 events; ends with exactly one
 * message_complete, errors throw ModelError. Text, reasoning, `encrypted_content` and tool calls
 * are accumulated from the raw chunks (arguments concatenated by index, parsed at the end).
 */
export async function* streamChat(
  client: OpenAI,
  req: ModelRequest,
  signal: AbortSignal,
  warn: (msg: string, fields?: Record<string, unknown>) => void = () => {},
  scope: { orgId?: string } = {},
): AsyncGenerator<ModelStreamEvent> {
  if (signal.aborted) throw aborted();
  const body = buildRequest(req, scope);
  const open = () => client.chat.completions.create(body, { signal });
  let stream: Awaited<ReturnType<typeof open>> | undefined;
  try {
    stream = await open();
    const state: StreamState = {
      text: "",
      reasoning: "",
      encrypted: "",
      tools: new Map<number, ToolAcc>(),
      finish: null,
      usage: null,
    };
    for await (const chunk of stream) {
      if (signal.aborted) throw aborted();
      const finishedBefore = state.finish !== null;
      if (chunk.usage != null) state.usage = chunk.usage as RawUsage;
      for (const choice of chunk.choices ?? []) {
        for (const ev of processChoice(choice, state)) yield ev;
      }
      if (signal.aborted) throw aborted();
      // Stop rule: once finish_reason is in, stop when usage is in; without usage read at most one
      // more chunk (usage follows at once), then stop either way.
      if (state.finish !== null && (state.usage !== null || finishedBefore)) break;
    }
    if (signal.aborted) throw aborted();
    if (state.finish === null) {
      throw new ModelError("network", "Ark: stream ended before finish_reason");
    }

    // `include_usage` is always requested and Ark always sent the usage chunk live (2026-11-08);
    // a reply without one is still complete, so it finishes with zero usage and a warning
    if (state.usage === null) {
      warn("ark: the stream ended without a usage chunk", { model: req.model });
    }

    const content = buildTextAndThinkingContent(req.model, state);
    // A truncated (length) reply has incomplete tool arguments: not returned.
    const calls =
      state.finish === "length"
        ? []
        : [...state.tools.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    yield* emitAndBuildToolCalls(calls, content, signal);
    if (signal.aborted) throw aborted();
    yield {
      type: "message_complete",
      content,
      stopReason: stopReasonOf(state.finish, calls.length > 0),
      usage: usageOf(state.usage),
    };
  } catch (e) {
    throw toModelError(e, signal);
  } finally {
    stream?.controller.abort();
  }
}
