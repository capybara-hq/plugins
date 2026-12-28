import {
  type ContentBlock,
  ModelError,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
  type StopReason,
} from "@capybara-hq/plugin-sdk";
import type { Target } from "./config.js";
import { type ErrorBody, errorFromBody, errorFromResponse, toModelError } from "./errors.js";
import { headers } from "./http.js";
import type { Endpoint } from "./list.js";
import { buildRequest, type ThinkingOpaque, toolCallsDropped } from "./map-request.js";
import { PROVIDER } from "./tables.js";

/** One server-sent event. */
export interface SseEvent {
  event: string;
  data: string;
}

interface SseParserState {
  event: string;
  data: string[];
}

function flushSseEvent(state: SseParserState): SseEvent | null {
  const out =
    state.data.length > 0 ? { event: state.event || "message", data: state.data.join("\n") } : null;
  state.event = "";
  state.data = [];
  return out;
}

function consumeSseLine(line: string, state: SseParserState): SseEvent | null {
  if (line === "") return flushSseEvent(state);
  if (line.startsWith(":")) return null;
  const i = line.indexOf(":");
  const field = i < 0 ? line : line.slice(0, i);
  let value = i < 0 ? "" : line.slice(i + 1);
  if (value.startsWith(" ")) value = value.slice(1);
  if (field === "event") state.event = value;
  else if (field === "data") state.data.push(value);
  return null;
}

function flushSseTail(buf: string, state: SseParserState): SseEvent | null {
  if (buf !== "") {
    // a last line without its newline
    const i = buf.indexOf(":");
    if (i >= 0 && buf.slice(0, i) === "data") state.data.push(buf.slice(i + 1).replace(/^ /, ""));
  }
  return flushSseEvent(state);
}

/** Splits a byte stream into server-sent events (`event:` / `data:` lines, blank-line separated). */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buf = "";
  const state: SseParserState = { event: "", data: [] };
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        const ev = consumeSseLine(line, state);
        if (ev) yield ev;
        nl = buf.indexOf("\n");
      }
      if (done) {
        const ev = flushSseTail(buf, state);
        if (ev) yield ev;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** A native stream event's payload (live shape 2026-11-08). */
interface Chunk extends ErrorBody {
  output?: {
    choices?: {
      /** "null" (a string) until the last event; then stop / length / tool_calls. */
      finish_reason?: string | null;
      message?: {
        content?: string | { text?: string }[] | null;
        reasoning_content?: string | null;
        tool_calls?: {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }[];
      };
    }[];
  };
  usage?: RawUsage;
}

/**
 * Native usage, cumulative on every event. `input_tokens` includes the cached and the cache-written
 * tokens (live 2026-11-08: 5035 input with `cached_tokens` 5023 on the hit, with
 * `cache_creation_input_tokens` 5023 on the write), so both are subtracted.
 */
export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_creation_input_tokens?: number;
    /** Qwen4: the written tokens by TTL tier. */
    cache_creation?: {
      ephemeral_5m_input_tokens?: number;
      ephemeral_1h_input_tokens?: number;
    };
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function usageOf(raw: RawUsage | null): ModelUsage {
  const cached = num(raw?.prompt_tokens_details?.cached_tokens);
  const written = num(raw?.prompt_tokens_details?.cache_creation_input_tokens);
  const tiers = raw?.prompt_tokens_details?.cache_creation;
  const m5 = num(tiers?.ephemeral_5m_input_tokens);
  const h1 = num(tiers?.ephemeral_1h_input_tokens);
  // Only a split that sums to the written tokens is reported
  const byTtl =
    m5 + h1 > 0 && m5 + h1 === written
      ? [
          ...(m5 > 0 ? [{ ttl: 300, tokens: m5 }] : []),
          ...(h1 > 0 ? [{ ttl: 3600, tokens: h1 }] : []),
        ]
      : [];
  return {
    inputTokens: Math.max(0, num(raw?.input_tokens) - cached - written),
    outputTokens: num(raw?.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: written,
    ...(byTtl.length > 0 ? { cacheWriteByTtl: byTtl } : {}),
  };
}

function textOf(content: string | { text?: string }[] | null | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
}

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
    default:
      return "other";
  }
}

const aborted = () => new ModelError("aborted", "Request aborted");

const GENERATION_PATH: Record<Endpoint, string> = {
  text: "/api/v1/services/aigc/text-generation/generation",
  multimodal: "/api/v1/services/aigc/multimodal-generation/generation",
};

interface ToolAcc {
  id: string;
  name: string;
  args: string;
  started: boolean;
}

type RawToolCall = NonNullable<
  NonNullable<NonNullable<NonNullable<Chunk["output"]>["choices"]>[number]["message"]>["tool_calls"]
>[number];

interface GenerationState {
  text: string;
  reasoning: string;
  tools: Map<number, ToolAcc>;
  finish: string | null;
  usage: RawUsage | null;
}

function parseChunkEvent(ev: SseEvent): Chunk {
  let chunk: Chunk;
  try {
    chunk = JSON.parse(ev.data) as Chunk;
  } catch (cause) {
    throw new ModelError("server", "Bailian: malformed stream event", { cause });
  }
  if (ev.event === "error" || (chunk.code && chunk.output === undefined)) {
    throw errorFromBody(undefined, chunk);
  }
  return chunk;
}

function applyToolCallDelta(tools: Map<number, ToolAcc>, tc: RawToolCall): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  const index = typeof tc.index === "number" ? tc.index : 0;
  const acc = tools.get(index) ?? { id: "", name: "", args: "", started: false };
  // The id is fixed when the call starts (synthesized if absent); an id that arrives after the
  // start is ignored, so message_complete carries the id the start event announced
  if (tc.id && !acc.started) acc.id = tc.id;
  // Name assigned whole: some services repeat it in every delta
  if (tc.function?.name) acc.name = tc.function.name;
  const fragment = tc.function?.arguments;
  if (fragment) acc.args += fragment;
  tools.set(index, acc);
  if (!acc.started) {
    // Start once the name is known (an upstream may send the arguments first); an upstream
    // that never sends an id gets a synthesized one, reused in message_complete
    // No name yet: keep the arguments, start (and flush them) once the name arrives
    if (acc.name === "") return events;
    acc.id = acc.id !== "" ? acc.id : `call_${index}`;
    acc.started = true;
    events.push({ type: "tool_call_start", id: acc.id, name: acc.name });
    if (acc.args !== "") events.push({ type: "tool_call_delta", id: acc.id, input: acc.args });
  } else if (fragment) {
    events.push({ type: "tool_call_delta", id: acc.id, input: fragment });
  }
  return events;
}

function processChunk(
  chunk: Chunk,
  state: GenerationState,
  dropCalls: boolean,
): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  if (chunk.usage) state.usage = chunk.usage;
  const choice = chunk.output?.choices?.[0];
  const msg = choice?.message;
  const r = msg?.reasoning_content;
  if (typeof r === "string" && r !== "") {
    state.reasoning += r;
    events.push({ type: "thinking_delta", text: r });
  }
  const delta = textOf(msg?.content);
  if (delta !== "") {
    state.text += delta;
    events.push({ type: "text_delta", text: delta });
  }
  // toolChoice "none" is enforced here, not by the request (toolCallsDropped)
  for (const tc of dropCalls ? [] : (msg?.tool_calls ?? [])) {
    events.push(...applyToolCallDelta(state.tools, tc));
  }
  const f = choice?.finish_reason;
  if (typeof f === "string" && f !== "" && f !== "null") {
    state.finish = f;
  }
  return events;
}

function buildBaseContent(model: string, state: GenerationState): ContentBlock[] {
  const content: ContentBlock[] = [];
  if (state.reasoning !== "") {
    content.push({
      type: "thinking",
      text: state.reasoning,
      opaque: {
        provider: PROVIDER,
        model,
        data: { field: "reasoning_content" } satisfies ThinkingOpaque,
      },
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
 * One native streaming generation as model-provider@2 events: ends with exactly one
 * message_complete or throws ModelError (an `event:error` by its code, a stream ending before a
 * finish_reason as network). Text, thinking and tool calls (by index, arguments concatenated) are
 * accumulated from the raw events.
 */
export async function* streamGeneration(
  t: Target,
  req: ModelRequest,
  endpoint: Endpoint,
  signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
  if (signal.aborted) throw aborted();
  const body = buildRequest(req, endpoint);
  const dropCalls = toolCallsDropped(req);
  // Our own controller also closes the connection when the caller stops iterating early
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await t.request(endpoint)(`${t.baseUrl}${GENERATION_PATH[endpoint]}`, {
      method: "POST",
      redirect: "error",
      headers: headers(t, {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-DashScope-SSE": "enable",
      }),
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!res.ok) throw await errorFromResponse(res);
    if (res.body === null) throw new ModelError("network", "Bailian: empty response body");

    const state: GenerationState = {
      text: "",
      reasoning: "",
      tools: new Map<number, ToolAcc>(),
      finish: null,
      usage: null,
    };
    for await (const ev of parseSse(res.body)) {
      if (signal.aborted) throw aborted();
      const chunk = parseChunkEvent(ev);
      for (const out of processChunk(chunk, state, dropCalls)) yield out;
      // The last event carries the final usage; the server closes the stream after it
      if (state.finish !== null) break;
    }
    if (signal.aborted) throw aborted();
    if (state.finish === null) {
      throw new ModelError("network", "Bailian: stream ended before finish_reason");
    }

    const content = buildBaseContent(req.model, state);
    // Cut by max tokens: the arguments are incomplete, the calls are not returned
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
    signal.removeEventListener("abort", onAbort);
    ac.abort();
  }
}
