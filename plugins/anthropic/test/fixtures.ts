import {
  type FakeRequest,
  type FakeResponse,
  isPngBase64,
  pdfSampleWord,
} from "@capybara-hq/testing";

/** 手写的 Anthropic Messages API 夹具：按原生 SSE 格式回放。 */

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; inputJson: string }
  | { type: "fallback"; from: string; to: string };

interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number };
}

const chunks = (s: string, n: number): string[] => {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length > 0 ? out : [""];
};

const ev = (event: string, data: unknown) => ({ event, data: JSON.stringify(data) });

/** 生成一条完整消息的 SSE 事件序列。 */
export function sseMessage(opts: {
  model: string;
  blocks: Block[];
  stopReason: string;
  usage: Usage;
  delayMs?: number;
}): FakeResponse {
  const events: { event?: string; data: string }[] = [];
  events.push(
    ev("message_start", {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: opts.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: opts.usage.input_tokens,
          output_tokens: 1,
          cache_read_input_tokens: opts.usage.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: opts.usage.cache_creation_input_tokens ?? 0,
          ...(opts.usage.cache_creation ? { cache_creation: opts.usage.cache_creation } : {}),
        },
      },
    }),
  );
  opts.blocks.forEach((b, index) => {
    if (b.type === "text") {
      events.push(
        ev("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
      );
      for (const c of chunks(b.text, 4)) {
        events.push(
          ev("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: c },
          }),
        );
      }
    } else if (b.type === "thinking") {
      events.push(
        ev("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        }),
      );
      for (const c of chunks(b.thinking, 6)) {
        events.push(
          ev("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: c },
          }),
        );
      }
      events.push(
        ev("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: b.signature },
        }),
      );
    } else if (b.type === "fallback") {
      events.push(
        ev("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "fallback",
            from: { model: b.from },
            to: { model: b.to },
            trigger: { type: "refusal", category: "cyber" },
          },
        }),
      );
    } else {
      events.push(
        ev("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: b.id, name: b.name, input: {} },
        }),
      );
      for (const c of chunks(b.inputJson, 5)) {
        events.push(
          ev("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: c },
          }),
        );
      }
    }
    events.push(ev("content_block_stop", { type: "content_block_stop", index }));
  });
  events.push(
    ev("message_delta", {
      type: "message_delta",
      delta: { stop_reason: opts.stopReason, stop_sequence: null },
      usage: {
        input_tokens: opts.usage.input_tokens,
        output_tokens: opts.usage.output_tokens,
        cache_read_input_tokens: opts.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: opts.usage.cache_creation_input_tokens ?? 0,
        ...(opts.usage.cache_creation ? { cache_creation: opts.usage.cache_creation } : {}),
      },
    }),
  );
  events.push(ev("message_stop", { type: "message_stop" }));
  return opts.delayMs !== undefined
    ? { status: 200, sse: events, delayMs: opts.delayMs }
    : { status: 200, sse: events };
}

export const errorJson = (
  status: number,
  type: string,
  message: string,
  headers?: Record<string, string>,
): FakeResponse => ({
  status,
  json: { type: "error", error: { type, message }, request_id: "req_fixture" },
  ...(headers !== undefined ? { headers } : {}),
});

/** 不支持思考与 effort 的测试模型 id（含此片段）。 */
export const NO_THINKING = "nothink";
/** id 含此串的模型：effort 带档位信息，只支持 low / medium / max（xhigh 为 null）。 */
export const FEW_EFFORT_LEVELS = "fewlevels";
/** id 含此串的模型：effort 只带一个逐档字段且为 null（`xhigh: null`），其余档位字段缺失。 */
export const NULL_EFFORT_LEVELS = "nulllevels";

/** Models API 的模型对象；id 含 {@link NO_THINKING} 时 thinking / effort 都不支持。 */
export function modelObject(id: string): unknown {
  if (id.includes(NO_THINKING)) {
    return {
      type: "model",
      id,
      display_name: id,
      created_at: "2026-01-01T00:00:00Z",
      max_input_tokens: 200_000,
      max_tokens: 8_192,
      capabilities: {
        image_input: { supported: false },
        pdf_input: { supported: false },
        thinking: { supported: false, types: { adaptive: { supported: false } } },
        effort: { supported: false },
      },
    };
  }
  return {
    type: "model",
    id,
    display_name: id,
    created_at: "2026-01-01T00:00:00Z",
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: {
      image_input: { supported: true },
      pdf_input: { supported: true },
      thinking: { supported: true, types: { adaptive: { supported: true } } },
      effort: id.includes(FEW_EFFORT_LEVELS)
        ? {
            supported: true,
            low: { supported: true },
            medium: { supported: true },
            high: { supported: false },
            xhigh: null,
            max: { supported: true },
          }
        : id.includes(NULL_EFFORT_LEVELS)
          ? { supported: true, xhigh: null }
          : { supported: true },
    },
  };
}

interface Body {
  model: string;
  system?: { type: string; text: string; cache_control?: unknown }[];
  messages: { role: string; content: string | { type: string; [k: string]: unknown }[] }[];
  tools?: { name: string; eager_input_streaming?: boolean }[];
  output_config?: { effort?: string };
  thinking?: { type: string; display?: string };
  tool_choice?: unknown;
  fallbacks?: unknown;
}

const lastUserBlocks = (b: Body) => {
  for (let i = b.messages.length - 1; i >= 0; i--) {
    const m = b.messages[i];
    if (m?.role === "user") return typeof m.content === "string" ? [] : m.content;
  }
  return [];
};

/** 违反 Anthropic 当前协议约束时返回 400（夹具也替真实接口把关）。 */
function protocolViolation(b: Body, headers: Record<string, string>, path: string): string | null {
  const json = JSON.stringify(b);
  if (json.includes("budget_tokens")) return "budget_tokens is not supported";
  if (b.model.includes(NO_THINKING)) {
    if (b.thinking !== undefined) return "thinking is not supported on this model";
    if (b.output_config?.effort !== undefined) return "effort is not supported on this model";
  } else {
    if (b.thinking?.type !== "adaptive") return "thinking.type must be adaptive";
    if (b.thinking.display !== "summarized" && b.thinking.display !== "omitted")
      return "thinking.display must be summarized or omitted";
  }
  if (b.tool_choice !== undefined) return "tool_choice must not be set";
  if (b.tools?.some((t) => t.eager_input_streaming !== true))
    return "eager_input_streaming expected";
  const beta = headers["anthropic-beta"] ?? "";
  const fallbackModel = [
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-fable-5-1",
    "claude-sonnet-5-5",
  ].includes(b.model);
  if (fallbackModel) {
    if (
      b.fallbacks !== "default" ||
      !beta.includes("server-side-fallback-2026-07-01") ||
      !path.includes("beta=true")
    ) {
      return "expected server-side fallbacks";
    }
  } else if (b.fallbacks !== undefined || beta.includes("server-side-fallback")) {
    return "fallbacks not supported for this model";
  }
  // R38：插件不再发原生 role: "system"，中途 system 一律是 "[system]" user 文本
  if (b.messages.some((m) => m.role === "system")) return "native system messages are not expected";
  for (const m of b.messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const c of m.content) {
      if (c.type === "thinking" && c.signature !== "sig-fixture-1")
        return "Invalid signature in thinking block";
    }
  }
  return null;
}

/**
 * 媒体样本的回答：只认 Anthropic 原生形状（image / document 的 base64 源、纯文本 document），
 * 并从内容里读出答案，所以一致性用例通过即证明映射正确。不是样本时返回 null。
 */
function mediaAnswer(blocks: { type: string; [k: string]: unknown }[]): string | null {
  for (const c of blocks) {
    const src = c.source as { type?: string; media_type?: string; data?: unknown } | undefined;
    if (c.type === "image" && src?.type === "base64" && src.media_type === "image/png") {
      if (isPngBase64(src.data)) return "Red.";
    }
    if (c.type === "document" && src?.type === "base64" && src.media_type === "application/pdf") {
      const word = pdfSampleWord(src.data);
      if (word !== null) return word;
    }
    if (c.type === "document" && src?.type === "text" && src.media_type === "text/plain") {
      const word = /secret word is (\w+)/.exec(String(src.data))?.[1];
      if (word !== undefined) return word;
    }
  }
  return null;
}

/** 一致性测试用的路由：按请求内容挑场景。 */
export function anthropicRoutes(): (req: FakeRequest) => FakeResponse {
  const cachedPrefixes = new Set<string>();
  return (req) => {
    if (req.path === "/v1/models") {
      const ids = ["claude-haiku-5-5", "unrelated", "claude-opus-5-5"];
      return {
        status: 200,
        json: { data: ids.map(modelObject), has_more: true, last_id: ids.at(-1) },
      };
    }
    const modelPath = /^\/v1\/models\/([^/?]+)/.exec(req.path);
    if (modelPath?.[1] !== undefined)
      return { status: 200, json: modelObject(decodeURIComponent(modelPath[1])) };
    if (!req.path.startsWith("/v1/messages")) return errorJson(404, "not_found_error", "not found");
    const b = req.body as Body;
    const violation = protocolViolation(b, req.headers, req.path);
    if (violation !== null) return errorJson(400, "invalid_request_error", violation);
    const model = b.model;
    const last = lastUserBlocks(b);
    const text = (t: string, usage: Usage = { input_tokens: 25, output_tokens: 8 }) =>
      sseMessage({ model, blocks: [{ type: "text", text: t }], stopReason: "end_turn", usage });

    const systemText = (b.system ?? []).map((s) => s.text).join("");
    if (systemText.length > 4000) {
      const cached = b.system?.some((s) => s.cache_control !== undefined) === true;
      const seen = cachedPrefixes.has(systemText);
      if (cached) cachedPrefixes.add(systemText);
      return text("Hello.", {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: cached && seen ? 5000 : 0,
        cache_creation_input_tokens: cached && !seen ? 5000 : 0,
      });
    }
    const media = mediaAnswer(last);
    if (media !== null) return text(media);
    if (last.some((c) => c.type === "tool_result")) return text("It is sunny and 22C in Paris.");
    if ((b.tools?.length ?? 0) > 0) {
      return sseMessage({
        model,
        blocks: [
          { type: "text", text: "Let me check." },
          {
            type: "tool_use",
            id: "toolu_fixture_1",
            name: b.tools?.[0]?.name ?? "tool",
            inputJson: '{"city": "Paris"}',
          },
        ],
        stopReason: "tool_use",
        usage: { input_tokens: 120, output_tokens: 30 },
      });
    }
    if (b.output_config?.effort !== undefined) {
      return sseMessage({
        model,
        blocks: [
          { type: "thinking", thinking: "17 * 23 = 391.", signature: "sig-fixture-1" },
          { type: "text", text: "391" },
        ],
        stopReason: "end_turn",
        usage: { input_tokens: 30, output_tokens: 40 },
      });
    }
    return text("Hello there, friend!");
  };
}
