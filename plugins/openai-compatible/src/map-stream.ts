import {
  type ContentBlock,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type StopReason,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { type ChunkDelta, PROVIDER, type RawUsage, type ThinkingOpaque } from "./dialects.js";
import { toModelError } from "./errors.js";
import { buildRequest, type ChatTarget, toolCallsDropped } from "./map-request.js";

/** 自己用 JSON.parse 解析工具参数：非对象或解析失败都是 invalid_request。 */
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

type FinishReason = NonNullable<OpenAI.Chat.ChatCompletionChunk.Choice["finish_reason"]> | string;

function stopReasonOf(finish: FinishReason, hasToolCall: boolean): StopReason {
  switch (finish) {
    case "stop":
    case "tool_calls":
      // 部分服务（如一些 vLLM 版本）带着工具调用却报 stop：有工具调用就是 tool_use
      return hasToolCall ? "tool_use" : "end_turn";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

interface ToolAcc {
  id: string;
  name: string;
  args: string;
  /** tool_call_start has been emitted (the id is then fixed). */
  started: boolean;
}

const aborted = () => new ModelError("aborted", "Request aborted");

interface StreamAcc {
  text: string;
  reasoning: string;
  tools: Map<number, ToolAcc>;
  finish: FinishReason | null;
  usage: RawUsage | null;
}

type ToolCallDelta = NonNullable<
  OpenAI.Chat.ChatCompletionChunk.Choice.Delta["tool_calls"]
>[number];

function applyToolCallDelta(
  tc: ToolCallDelta,
  tools: Map<number, ToolAcc>,
  out: ModelStreamEvent[],
): void {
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
    if (acc.name === "") return;
    acc.id = acc.id !== "" ? acc.id : `call_${tc.index}`;
    acc.started = true;
    out.push({ type: "tool_call_start", id: acc.id, name: acc.name });
    if (acc.args !== "") out.push({ type: "tool_call_delta", id: acc.id, input: acc.args });
  } else if (fragment) {
    out.push({ type: "tool_call_delta", id: acc.id, input: fragment });
  }
}

function applyChunk(
  chunk: OpenAI.Chat.ChatCompletionChunk,
  dialect: ChatTarget["dialect"],
  dropCalls: boolean,
  acc: StreamAcc,
): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  if (chunk.usage != null) acc.usage = chunk.usage as RawUsage;
  for (const choice of chunk.choices ?? []) {
    if (choice.index !== 0) continue;
    const delta = (choice.delta ?? {}) as ChunkDelta;
    const d = dialect.readDelta(delta);
    if (d.reasoning !== undefined) {
      acc.reasoning += d.reasoning;
      events.push({ type: "thinking_delta", text: d.reasoning });
    }
    if (d.text !== undefined) {
      acc.text += d.text;
      events.push({ type: "text_delta", text: d.text });
    }
    // toolChoice "none" on a dialect that omits it is enforced here (toolCallsDropped)
    if (!dropCalls) {
      for (const tc of delta.tool_calls ?? []) applyToolCallDelta(tc, acc.tools, events);
    }
    if (choice.finish_reason != null) acc.finish = choice.finish_reason;
  }
  return events;
}

function finalizeStream(
  acc: StreamAcc,
  finish: FinishReason,
  reqModel: string,
  dialect: ChatTarget["dialect"],
): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  const content: ContentBlock[] = [];
  if (acc.reasoning !== "") {
    content.push({
      type: "thinking",
      text: acc.reasoning,
      // Tag reasoning_content by the requested external model id (including endpoint name)
      opaque: {
        provider: PROVIDER,
        model: reqModel,
        data: { field: "reasoning_content" } satisfies ThinkingOpaque,
      },
    });
  }
  if (acc.text !== "") content.push({ type: "text", text: acc.text });
  // Truncated (length) tool arguments are incomplete and omitted
  const calls =
    finish === "length" ? [] : [...acc.tools.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
  for (const [i, c] of calls.entries()) {
    if (c.name === "") {
      throw new ModelError("invalid_request", `Tool call #${i} has no function name`);
    }
    // A call without arguments streamed no fragment: announce its input once, as `{}`
    if (c.args.trim() === "") events.push({ type: "tool_call_delta", id: c.id, input: "{}" });
    content.push({
      type: "tool_call",
      id: c.id,
      name: c.name,
      input: parseArguments(c.args, c.name),
    });
  }
  events.push({
    type: "message_complete",
    content,
    stopReason: stopReasonOf(finish, calls.length > 0),
    usage: dialect.usage(acc.usage),
  });
  return events;
}

function validateFinish(finish: FinishReason | null): FinishReason {
  if (finish === null) {
    throw new ModelError("network", "OpenAI-compatible stream ended before finish_reason");
  }
  // DeepSeek reports insufficient_system_resource when generation is interrupted; treat as retryable server error
  if (finish === "insufficient_system_resource") {
    throw new ModelError(
      "server",
      "OpenAI-compatible: generation interrupted (insufficient_system_resource)",
    );
  }
  return finish;
}

/**
 * Starts a streaming Chat Completions call and maps it to model-provider@2 events, ending with
 * exactly one message_complete event or throwing ModelError.
 */
export async function* streamChat(
  client: OpenAI,
  req: ModelRequest,
  opts: { signal: AbortSignal; target: ChatTarget },
): AsyncGenerator<ModelStreamEvent> {
  const { signal, target } = opts;
  const dialect = target.dialect;
  const dropCalls = toolCallsDropped(req, target);
  if (signal.aborted) throw aborted();
  const open = () => client.chat.completions.create(buildRequest(req, target), { signal });
  let stream: Awaited<ReturnType<typeof open>> | undefined;
  try {
    stream = await open();
    const acc: StreamAcc = {
      text: "",
      reasoning: "",
      tools: new Map<number, ToolAcc>(),
      finish: null,
      usage: null,
    };
    for await (const chunk of stream) {
      if (signal.aborted) throw aborted();
      const finishedBefore = acc.finish !== null;
      for (const ev of applyChunk(chunk, dialect, dropCalls, acc)) yield ev;
      if (signal.aborted) throw aborted();
      // Stop after finish_reason once usage arrives, or after at most one follow-up chunk
      if (acc.finish !== null && (acc.usage !== null || finishedBefore)) break;
    }
    if (signal.aborted) throw aborted();
    const finish = validateFinish(acc.finish);
    for (const ev of finalizeStream(acc, finish, req.model, dialect)) yield ev;
  } catch (e) {
    throw toModelError(e, signal);
  } finally {
    // Close the underlying connection if the caller stops early or we break after finish
    stream?.controller.abort();
  }
}
