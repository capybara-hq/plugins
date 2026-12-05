import {
  isModelError,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import {
  assertExtensionSecretsReachable,
  checkToolStream,
  describeModelProviderConformance,
  extensionDeploymentSecretValues,
  type FakeModelServer,
  type FakeResponse,
  startFakeModelServer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DIALECTS } from "../src/dialects.js";
import plugin, {
  createOpenAICompatibleProvider,
  type EndpointConfig,
  type EndpointModelConfig,
} from "../src/index.js";
import { chatRoutes, type Dialect, errorJson, sseChat, usageFor } from "./fixtures.js";

const PLUGIN = "openai-compatible";

const model = (id: string, over: Partial<EndpointModelConfig> = {}): EndpointModelConfig => ({
  id,
  contextWindow: 128_000,
  maxOutputTokens: 8192,
  ...over,
});

// ---- 夹具模式：三种方言各跑一遍 ----
// vision / documents 按各家文档：deepseek-flash 收图片不收 PDF；qwen3.8-flash 两者都收；
// ark 的 Chat API 不收 PDF（文档理解只走 Responses API）；generic 按 OpenAI 规格都可开启
const fixtureModels: Record<Dialect, EndpointModelConfig> = {
  generic: model("Qwen/Qwen3-8B", { vision: true, documents: true }),
  deepseek: model("deepseek-flash", { reasoning: true, caching: true, vision: true }),
  qwen: model("qwen3.8-flash", { reasoning: true, caching: true, vision: true, documents: true }),
  ark: model("doubao-seed-2-0-pro", { reasoning: true, caching: true, vision: true }),
};

for (const dialect of ["generic", "deepseek", "qwen", "ark"] as const) {
  describeModelProviderConformance(`openai-compatible ${dialect} (fixtures)`, async () => {
    const server = await startFakeModelServer(chatRoutes(dialect));
    const m = fixtureModels[dialect];
    return {
      plugin: PLUGIN,
      provider: createOpenAICompatibleProvider({
        net: { fetch },
        endpoints: [
          {
            name: dialect,
            baseUrl: `${server.url}/v1`,
            dialect,
            models: [m],
          },
        ],
        apiKeys: { [dialect]: "sk-fixture" },
      }),
      model: `${dialect}/${m.id}`,
      expect: {
        thinking: dialect !== "generic",
        caching: dialect === "deepseek" || dialect === "qwen",
      },
      teardown: () => server.stop(),
    };
  });
}

// ---- 真实接口模式 ----
const LIVE = {
  baseUrl: process.env.CAPYBARA_TEST_OAICOMPAT_BASE_URL,
  apiKey: process.env.CAPYBARA_TEST_OAICOMPAT_API_KEY,
  model: process.env.CAPYBARA_TEST_OAICOMPAT_MODEL,
  dialect: process.env.CAPYBARA_TEST_OAICOMPAT_DIALECT as Dialect | undefined,
  /** 可选：设为 1 时声明该模型 vision / documents，跑图片 / PDF 用例（模型须真的支持）。 */
  vision: process.env.CAPYBARA_TEST_OAICOMPAT_VISION === "1",
  documents: process.env.CAPYBARA_TEST_OAICOMPAT_DOCUMENTS === "1",
};
const liveReady = Boolean(LIVE.baseUrl && LIVE.apiKey && LIVE.model && LIVE.dialect);
if (!liveReady) {
  console.info(
    "[plugin-openai-compatible] CAPYBARA_TEST_OAICOMPAT_BASE_URL / _API_KEY / _MODEL / _DIALECT not set: live conformance skipped",
  );
}
// 真实接口的思考与缓存用例常超过默认 5 秒
describe.skipIf(!liveReady)("live", { timeout: 120_000 }, () => {
  const dialect = LIVE.dialect ?? "generic";
  describeModelProviderConformance(
    `openai-compatible (live, ${dialect}, ${LIVE.model})`,
    async () => ({
      plugin: PLUGIN,
      provider: createOpenAICompatibleProvider({
        net: { fetch },
        endpoints: [
          {
            name: "live",
            baseUrl: LIVE.baseUrl ?? "",
            dialect,
            models: [
              model(LIVE.model ?? "", {
                reasoning: dialect !== "generic",
                vision: LIVE.vision,
                documents: LIVE.documents,
              }),
            ],
          },
        ],
        apiKeys: { live: LIVE.apiKey ?? "" },
      }),
      model: `live/${LIVE.model}`,
      // Only dialects that declare a cache can hit one: DeepSeek's disk cache and Qwen's explicit
      // markers hit a repeated prefix reliably; Ark's implicit cache does not guarantee a hit
      expect: {
        thinking: dialect !== "generic",
        caching: DIALECTS[dialect].cache !== undefined && dialect !== "ark",
      },
      cachePrefixTokens: 2000,
      teardown: async () => {},
    }),
  );
});

/**
 * History caching on the dialects that send cache fields. qwen (explicit markers on the history
 * tail): the second turn reads the first request's history, not just the system prompt, from the
 * cache. ark (implicit cache with a per-conversation prompt_cache_key): a hit is not guaranteed,
 * so only the usage mapping is checked. The prefix is unique per
 * run so an earlier run's entry cannot answer.
 */
describe.skipIf(!liveReady || (LIVE.dialect !== "qwen" && LIVE.dialect !== "ark"))(
  "live history cache",
  { timeout: 120_000 },
  () => {
    it("the second turn reads the history from the cache (qwen) / maps cache usage (ark)", async () => {
      const provider = createOpenAICompatibleProvider({
        net: { fetch },
        endpoints: [
          {
            name: "live",
            baseUrl: LIVE.baseUrl ?? "",
            dialect: LIVE.dialect ?? "generic",
            models: [model(LIVE.model ?? "", { reasoning: true })],
          },
        ],
        apiKeys: { live: LIVE.apiKey ?? "" },
      });
      const run = async (r: ModelRequest) => {
        for await (const e of provider.stream(r, { signal: AbortSignal.timeout(100_000) })) {
          if (e.type === "message_complete") return e;
        }
        throw new Error("no message_complete");
      };
      const nonce = Math.random().toString(36).slice(2);
      const lines = (tag: string, n: number) =>
        Array.from(
          { length: n },
          (_, i) => `${tag} ${i}: reference note ${i * 7} (${nonce}).`,
        ).join("\n");
      const first: ModelRequest = {
        model: `live/${LIVE.model}`,
        system: [{ text: `You answer in one word.\n${lines("Rule", 200)}`, cache: true }],
        messages: [
          { role: "user", content: [{ type: "text", text: `${lines("Fact", 200)}\nSay OK.` }] },
        ],
        tools: [],
        maxOutputTokens: 64,
        params: { thinking: "off" },
      };
      const r1 = await run(first);
      const r2 = await run({
        ...first,
        messages: [
          ...first.messages,
          { role: "assistant", content: r1.content.filter((b) => b.type === "text") },
          { role: "user", content: [{ type: "text", text: "Again: say OK." }] },
        ],
      });
      console.info(
        `[plugin-openai-compatible] live history cache (${LIVE.dialect}, ${LIVE.model}): first ${JSON.stringify(r1.usage)}, second ${JSON.stringify(r2.usage)}`,
      );
      const total = (u: typeof r1.usage) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
      if (LIVE.dialect === "qwen") {
        // explicit markers: the whole first request is read back (the system prompt alone is
        // about half of it)
        expect(r2.usage.cacheReadTokens).toBeGreaterThan(total(r1.usage) * 0.6);
      } else {
        // Ark's implicit cache does not guarantee a hit (core#957 §9.3): only the usage mapping
        expect(r2.usage.cacheWriteTokens).toBe(0);
        expect(r2.usage.cacheReadTokens).toBeGreaterThanOrEqual(0);
        expect(total(r2.usage)).toBeGreaterThan(total(r1.usage));
      }
    });
  },
);

// Core's tool rename (spec §15): a continued conversation keeps the release candidate's tool
// names in its history while the tool list carries the new ones; the API must accept that.
describe.skipIf(!liveReady)("live history with renamed tools", { timeout: 60_000 }, () => {
  it("accepts a history tool name absent from the tool list", async () => {
    const provider = createOpenAICompatibleProvider({
      net: { fetch },
      endpoints: [
        {
          name: "live",
          baseUrl: LIVE.baseUrl ?? "",
          dialect: LIVE.dialect ?? "generic",
          models: [model(LIVE.model ?? "", { reasoning: LIVE.dialect !== "generic" })],
        },
      ],
      apiKeys: { live: LIVE.apiKey ?? "" },
    });
    const events: ModelStreamEvent[] = [];
    const r: ModelRequest = {
      model: `live/${LIVE.model}`,
      system: [{ text: "Be brief.", cache: false }],
      messages: [
        { role: "user", content: [{ type: "text", text: "List the files in /workspace." }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call_legacy_1",
              name: "sandbox_bash",
              input: { command: "ls /workspace" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", callId: "call_legacy_1", content: "notes.md", isError: false },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Which file did you find?" }] },
      ],
      tools: [
        {
          name: "Bash",
          description: "Run a shell command in the sandbox.",
          inputSchema: {
            type: "object",
            properties: { command: { type: "string" }, description: { type: "string" } },
            required: ["command", "description"],
          },
        },
      ],
      maxOutputTokens: 200,
      params: {},
    };
    for await (const e of provider.stream(r, { signal: new AbortController().signal })) {
      events.push(e);
    }
    expect(events.at(-1)?.type).toBe("message_complete");
  });
});

// ---- 流的边界与错误映射 ----
const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "ds/deepseek-flash",
  system: [{ text: "Be brief.", cache: false }],
  messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
  tools: [],
  maxOutputTokens: 256,
  params: {},
  ...over,
});

async function drain(
  p: ModelProvider,
  r: ModelRequest,
  signal = new AbortController().signal,
): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const e of p.stream(r, { signal })) out.push(e);
  return out;
}

async function streamError(p: ModelProvider, r: ModelRequest = req()): Promise<unknown> {
  try {
    await drain(p, r);
  } catch (e) {
    return e;
  }
  throw new Error("expected stream to throw");
}

const complete = (events: ModelStreamEvent[]) => {
  const done = events.at(-1);
  if (done?.type !== "message_complete") throw new Error("expected message_complete last");
  return done;
};

const kindOf = (e: unknown) => (isModelError(e) ? e.kind : `not a ModelError: ${String(e)}`);

describe("openai-compatible: stream edge cases and errors", () => {
  let server: FakeModelServer;
  let next: () => FakeResponse;
  const endpoints = (over: Partial<EndpointConfig> = {}): EndpointConfig[] => [
    {
      name: "ds",
      baseUrl: `${server.url}/v1`,
      dialect: "deepseek",
      models: [model("deepseek-flash", { reasoning: true })],
      ...over,
    },
    {
      name: "local",
      baseUrl: `${server.url}/v1`,
      dialect: "generic",
      models: [model("org/model-a", { streamIdleTimeoutMs: 120_000, vision: true })],
    },
  ];
  const provider = (over: Partial<EndpointConfig> = {}) =>
    createOpenAICompatibleProvider({
      net: { fetch },
      endpoints: endpoints(over),
      apiKeys: { ds: "sk-fixture" },
    });
  const ds = (o: Parameters<typeof sseChat>[0]) => () => sseChat(o);

  beforeAll(async () => {
    server = await startFakeModelServer(() => next());
  });
  afterAll(async () => {
    await server?.stop();
  });

  it("lists models as <endpoint>/<model> with capabilities and parameters", async () => {
    const models = await provider().listModels();
    expect(models.map((m) => m.id)).toEqual(["ds/deepseek-flash", "local/org/model-a"]);
    const local = models[1];
    expect(local?.capabilities).toEqual({
      tools: true,
      vision: true,
      reasoning: false,
      midConversationSystem: false,
      documents: false,
    });
    expect(local?.streamIdleTimeoutMs).toBe(120_000);
    expect(models[0]?.capabilities.midConversationSystem).toBe(false);
    expect(models[0]?.parameters.map((p) => p.key)).toEqual([
      "thinking",
      "effort",
      "temperature",
      "maxOutputTokens",
    ]);
  });

  it("routes by endpoint, sends the upstream model id, omits Authorization without apiKey", async () => {
    next = ds({
      model: "x",
      text: "ok",
      finish: "stop",
      usage: usageFor("generic", { total: 5, output: 1 }),
    });
    await drain(provider(), req({ model: "local/org/model-a" }));
    const sent = server.requests.at(-1);
    expect(sent?.path).toBe("/v1/chat/completions");
    expect((sent?.body as { model?: string } | undefined)?.model).toBe("org/model-a");
    expect(sent?.headers.authorization).toBeUndefined();
    await drain(provider(), req());
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer sk-fixture");
  });

  it('deepseek model configured reasoning: false -> request sends thinking { type: "disabled" }', async () => {
    const reply = () =>
      ds({
        model: "x",
        text: "ok",
        finish: "stop",
        usage: usageFor("deepseek", { total: 5, output: 1 }),
      })();
    next = reply;
    await drain(provider({ models: [model("deepseek-flash", { reasoning: false })] }), req());
    expect((server.requests.at(-1)?.body as { thinking?: unknown } | undefined)?.thinking).toEqual({
      type: "disabled",
    });
    next = reply;
    await drain(provider(), req());
    expect(server.requests.at(-1)?.body).not.toHaveProperty("thinking");
  });

  it("unknown model -> invalid_request", async () => {
    expect(kindOf(await streamError(provider(), req({ model: "ds/nope" })))).toBe(
      "invalid_request",
    );
    expect(kindOf(await streamError(provider(), req({ model: "nope" })))).toBe("invalid_request");
  });

  it("accumulates reasoning, text and parallel tool calls; opaque tags the request model", async () => {
    next = ds({
      model: "deepseek-flash",
      reasoning: "Think twice.",
      text: "Checking both.",
      toolCalls: [
        { id: "call_a", name: "get_weather", args: '{"city":"Paris"}' },
        { id: "call_b", name: "get_weather", args: '{"city":"Rome"}' },
      ],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 100, cached: 64, output: 20 }),
    });
    const events = await drain(provider(), req());
    const done = complete(events);
    expect(done.stopReason).toBe("tool_use");
    expect(events.flatMap((e) => (e.type === "thinking_delta" ? [e.text] : [])).join("")).toBe(
      "Think twice.",
    );
    expect(done.content).toEqual([
      {
        type: "thinking",
        text: "Think twice.",
        opaque: {
          provider: PLUGIN,
          model: "ds/deepseek-flash",
          data: { field: "reasoning_content" },
        },
      },
      { type: "text", text: "Checking both." },
      { type: "tool_call", id: "call_a", name: "get_weather", input: { city: "Paris" } },
      { type: "tool_call", id: "call_b", name: "get_weather", input: { city: "Rome" } },
    ]);
    expect(done.usage).toEqual({
      inputTokens: 36,
      outputTokens: 20,
      cacheReadTokens: 64,
      cacheWriteTokens: 0,
    });
  });

  it("generic dialect ignores reasoning_content", async () => {
    next = ds({
      model: "m",
      reasoning: "hidden",
      text: "Hi",
      finish: "stop",
      usage: usageFor("generic", { total: 5, output: 1 }),
    });
    const done = complete(await drain(provider(), req({ model: "local/org/model-a" })));
    expect(done.content).toEqual([{ type: "text", text: "Hi" }]);
  });

  it("streams tool call input: a start per call, argument deltas, a synthesized id when absent", async () => {
    next = () =>
      sseChat({
        model: "m",
        toolCalls: [
          { id: "call_a", name: "get_weather", args: '{"city":"Paris"}' },
          { id: "", name: "get_weather", args: '{"city":"Rome"}' },
        ],
        finish: "tool_calls",
        usage: usageFor("deepseek", { total: 5, output: 1 }),
      });
    const events = await drain(provider(), req());
    const done = complete(events);
    const starts = events.flatMap((e) => (e.type === "tool_call_start" ? [[e.id, e.name]] : []));
    expect(starts).toEqual([
      ["call_a", "get_weather"],
      ["call_1", "get_weather"],
    ]);
    const input = (id: string) =>
      events
        .flatMap((e) => (e.type === "tool_call_delta" && e.id === id ? [e.input] : []))
        .join("");
    expect(JSON.parse(input("call_a"))).toEqual({ city: "Paris" });
    expect(JSON.parse(input("call_1"))).toEqual({ city: "Rome" });
    // The synthesized id is the one message_complete carries
    expect(done.content.flatMap((b) => (b.type === "tool_call" ? [b.id] : []))).toEqual([
      "call_a",
      "call_1",
    ]);
    expect(checkToolStream(events, done)).toEqual([]);
  });

  it("toolChoice none: dropped calls on deepseek (omitted field), tool_choice none on generic", async () => {
    const weather = {
      name: "get_weather",
      description: "Get the weather.",
      inputSchema: { type: "object", properties: { city: { type: "string" } } },
    };
    next = ds({
      model: "m",
      text: "Checking.",
      toolCalls: [{ id: "call_a", name: "get_weather", args: '{"city": "Paris"}' }],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    const events = await drain(provider(), req({ tools: [weather], toolChoice: "none" }));
    expect(events.some((e) => e.type === "tool_call_start" || e.type === "tool_call_delta")).toBe(
      false,
    );
    const done = complete(events);
    expect(done.content).toEqual([{ type: "text", text: "Checking." }]);
    expect(done.stopReason).toBe("end_turn");
    const body = server.requests.at(-1)?.body as Record<string, unknown>;
    expect(body.tools).toHaveLength(1);
    expect("tool_choice" in body).toBe(false);
    // generic sends the standard field and passes the stream through unchanged
    await drain(
      provider(),
      req({ model: "local/org/model-a", tools: [weather], toolChoice: "none" }),
    );
    const generic = server.requests.at(-1)?.body as Record<string, unknown>;
    expect(generic.tool_choice).toBe("none");
  });

  it("a call without arguments streams one `{}` delta before message_complete", async () => {
    next = ds({
      model: "m",
      toolCalls: [{ id: "call_z", name: "ping", args: "" }],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    const events = await drain(provider(), req());
    expect(events.flatMap((e) => (e.type === "tool_call_delta" ? [e.input] : []))).toEqual(["{}"]);
    expect(checkToolStream(events, complete(events))).toEqual([]);
  });

  it("raw tool_calls chunks: arguments before the name, a late id, interleaved indexes", async () => {
    const raw = (toolChunks: unknown[][]): FakeResponse => {
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
        JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices, ...extra });
      const data = toolChunks.map((tc) =>
        chunk([{ index: 0, delta: { tool_calls: tc }, finish_reason: null }]),
      );
      data.push(chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
      data.push(chunk([], { usage: usageFor("deepseek", { total: 5, output: 1 }) }));
      data.push("[DONE]");
      return { status: 200, sse: data.map((d) => ({ data: d })) };
    };
    const inputs = (events: ModelStreamEvent[], id: string) =>
      events.flatMap((e) => (e.type === "tool_call_delta" && e.id === id ? [e.input] : []));
    const starts = (events: ModelStreamEvent[]) =>
      events.flatMap((e) => (e.type === "tool_call_start" ? [[e.id, e.name]] : []));

    // The name arrives in the second chunk: one start, the earlier arguments flushed after it
    next = () =>
      raw([
        [{ index: 0, function: { arguments: '{"a"' } }],
        [{ index: 0, id: "call_n", function: { name: "t", arguments: ":1}" } }],
      ]);
    let events = await drain(provider(), req());
    expect(starts(events)).toEqual([["call_n", "t"]]);
    expect(inputs(events, "call_n").join("")).toBe('{"a":1}');
    expect(checkToolStream(events, complete(events))).toEqual([]);

    // The id arrives after the start: the synthesized id stays, in message_complete too
    next = () =>
      raw([
        [{ index: 0, function: { name: "t", arguments: '{"a"' } }],
        [{ index: 0, id: "call_late", function: { arguments: ":1}" } }],
      ]);
    events = await drain(provider(), req());
    expect(starts(events)).toEqual([["call_0", "t"]]);
    expect(complete(events).content).toEqual([
      { type: "tool_call", id: "call_0", name: "t", input: { a: 1 } },
    ]);
    expect(checkToolStream(events, complete(events))).toEqual([]);

    // Two calls whose fragments alternate
    next = () =>
      raw([
        [{ index: 0, id: "x", function: { name: "t", arguments: '{"a"' } }],
        [{ index: 1, id: "y", function: { name: "t", arguments: '{"b"' } }],
        [{ index: 0, function: { arguments: ":1}" } }],
        [{ index: 1, function: { arguments: ":2}" } }],
      ]);
    events = await drain(provider(), req());
    expect(starts(events)).toEqual([
      ["x", "t"],
      ["y", "t"],
    ]);
    expect(inputs(events, "x").join("")).toBe('{"a":1}');
    expect(inputs(events, "y").join("")).toBe('{"b":2}');
    expect(checkToolStream(events, complete(events))).toEqual([]);
  });

  it("finish_reason mapping: length -> max_tokens (partial tool calls dropped), content_filter -> refusal", async () => {
    next = ds({
      model: "m",
      text: "Partial",
      toolCalls: [{ id: "call_x", name: "t", args: '{"a":' }],
      finish: "length",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    const d1 = complete(await drain(provider(), req()));
    expect(d1.stopReason).toBe("max_tokens");
    expect(d1.content).toEqual([{ type: "text", text: "Partial" }]);
    next = ds({
      model: "m",
      text: "",
      finish: "content_filter",
      usage: usageFor("deepseek", { total: 5, output: 0 }),
    });
    expect(complete(await drain(provider(), req())).stopReason).toBe("refusal");
  });

  it("usage in the finish chunk is accepted", async () => {
    next = ds({
      model: "m",
      text: "Hi",
      finish: "stop",
      usage: usageFor("deepseek", { total: 10, cached: 4, output: 2 }),
      usageInFinishChunk: true,
    });
    expect(complete(await drain(provider(), req())).usage).toEqual({
      inputTokens: 6,
      outputTokens: 2,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    });
  });

  it("malformed tool_calls arguments -> invalid_request", async () => {
    next = ds({
      model: "m",
      toolCalls: [{ id: "call_bad", name: "get_weather", args: '{"city": Paris' }],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    expect(kindOf(await streamError(provider()))).toBe("invalid_request");
    next = ds({
      model: "m",
      toolCalls: [{ id: "call_arr", name: "get_weather", args: "[1,2]" }],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    expect(kindOf(await streamError(provider()))).toBe("invalid_request");
  });

  it("stops reading after finish_reason + usage even if the connection stays open", async () => {
    next = ds({
      model: "m",
      text: "Done",
      finish: "stop",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
      keepOpen: true,
      omitDone: true,
    });
    const started = Date.now();
    const done = complete(await drain(provider(), req()));
    expect(done.content).toEqual([{ type: "text", text: "Done" }]);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 5000);

  it("server that never sends usage and keeps the connection open: finish + one more chunk ends the read", async () => {
    next = ds({
      model: "m",
      text: "No usage",
      finish: "stop",
      trailingChunk: true,
      keepOpen: true,
      omitDone: true,
    });
    const started = Date.now();
    const done = complete(await drain(provider(), req()));
    expect(done.content).toEqual([{ type: "text", text: "No usage" }]);
    expect(done.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(Date.now() - started).toBeLessThan(3000);
    // 收到 [DONE] 也结束（连接保持打开）
    next = ds({ model: "m", text: "Done", finish: "stop", keepOpen: true });
    expect(complete(await drain(provider(), req())).stopReason).toBe("end_turn");
  }, 8000);

  it("tool call name is assigned, not concatenated; a call without a name -> invalid_request", async () => {
    next = ds({
      model: "m",
      toolCalls: [
        { id: "call_r", name: "get_weather", args: '{"city":"Paris"}', repeatName: true },
      ],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    expect(complete(await drain(provider(), req())).content).toEqual([
      { type: "tool_call", id: "call_r", name: "get_weather", input: { city: "Paris" } },
    ]);
    next = ds({
      model: "m",
      toolCalls: [{ id: "call_n", name: "", args: "{}" }],
      finish: "tool_calls",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    expect(kindOf(await streamError(provider()))).toBe("invalid_request");
  });

  it("DeepSeek finish_reason insufficient_system_resource -> retryable server error", async () => {
    next = ds({
      model: "m",
      text: "Cut",
      finish: "insufficient_system_resource",
      usage: usageFor("deepseek", { total: 5, output: 1 }),
    });
    const e = await streamError(provider());
    expect(kindOf(e)).toBe("server");
    expect(isModelError(e) && e.retryable).toBe(true);
  });

  it("stream ending without finish_reason -> network", async () => {
    next = ds({ model: "m", text: "Half", finish: null, omitDone: true });
    expect(kindOf(await streamError(provider()))).toBe("network");
    next = ds({ model: "m", text: "Half", finish: null });
    expect(kindOf(await streamError(provider()))).toBe("network");
  });

  it("mid-stream error event -> server", async () => {
    next = ds({
      model: "m",
      text: "Hi",
      finish: "stop",
      midStreamError: { message: "boom", type: "server_error" },
    });
    expect(kindOf(await streamError(provider()))).toBe("server");
  });

  it("429 -> rate_limited with retryAfterMs", async () => {
    next = () => errorJson(429, { message: "Rate limit reached" }, { "retry-after": "2" });
    const e = await streamError(provider());
    expect(kindOf(e)).toBe("rate_limited");
    expect(isModelError(e) && e.retryAfterMs).toBe(2000);
  });

  it("HTTP status mapping", async () => {
    const cases: [number, string][] = [
      [400, "invalid_request"],
      [401, "auth"],
      [402, "auth"],
      [403, "auth"],
      [404, "invalid_request"],
      [408, "timeout"],
      [413, "context_overflow"],
      [422, "invalid_request"],
      [500, "server"],
      [503, "overloaded"],
    ];
    for (const [status, kind] of cases) {
      next = () => errorJson(status, { message: `status ${status}` });
      expect([status, kindOf(await streamError(provider()))]).toEqual([status, kind]);
    }
  });

  it("400 with code context_length_exceeded -> context_overflow", async () => {
    next = () => errorJson(400, { message: "too long", code: "context_length_exceeded" });
    expect(kindOf(await streamError(provider()))).toBe("context_overflow");
  });

  it("connection failure -> network", async () => {
    const p = createOpenAICompatibleProvider({
      net: { fetch },
      endpoints: [
        {
          name: "dead",
          baseUrl: "http://127.0.0.1:1/v1",
          dialect: "generic",
          models: [model("m")],
        },
      ],
    });
    expect(kindOf(await streamError(p, req({ model: "dead/m" })))).toBe("network");
  });

  it("abort on a stalled stream -> aborted", async () => {
    next = () => ({ stall: true });
    const ac = new AbortController();
    const pending = drain(provider(), req(), ac.signal).catch((e: unknown) => e);
    setTimeout(() => ac.abort(), 100);
    expect(kindOf(await pending)).toBe("aborted");
  });

  it("plugin manifest provides model-provider@2 and validates config", async () => {
    expect(plugin.name).toBe(PLUGIN);
    expect(plugin.provides).toEqual(["model-provider@2"]);
    const schema = plugin.config?.deployment;
    expect(
      schema?.safeParse({
        endpoints: [
          { name: "a", baseUrl: "http://x/v1", dialect: "generic", models: [model("m")] },
          { name: "a", baseUrl: "http://y/v1", dialect: "qwen", models: [model("n")] },
        ],
      }).success,
    ).toBe(false);
    expect(
      schema?.safeParse({
        endpoints: [
          { name: "a/b", baseUrl: "http://x/v1", dialect: "generic", models: [model("m")] },
        ],
      }).success,
    ).toBe(false);
    const ok = {
      endpoints: [
        {
          name: "ds",
          baseUrl: "https://api.deepseek.com",
          dialect: "deepseek",
          models: [model("deepseek-flash")],
        },
        { name: "local", baseUrl: "http://vllm/v1", dialect: "generic", models: [model("m")] },
      ],
      apiKeys: { ds: "sk-deepseek-secret-123" },
    };
    expect(schema?.safeParse(ok).success).toBe(true);
    // 密钥不在 endpoints[] 里
    expect(schema?.safeParse({ endpoints: [{ ...ok.endpoints[0], apiKey: "sk" }] }).success).toBe(
      false,
    );
    // apiKeys 的键必须是已配置的端点名
    const bad = schema?.safeParse({ ...ok, apiKeys: { nope: "sk-x" } });
    expect(bad?.success).toBe(false);
    expect(JSON.stringify(bad?.error?.issues)).toContain("nope");
    // documents 只能在接受 PDF 的方言上开启（generic、qwen）
    const docs = (dialect: string) =>
      schema?.safeParse({
        endpoints: [
          { name: "e", baseUrl: "http://x/v1", dialect, models: [model("m", { documents: true })] },
        ],
      });
    expect(docs("generic")?.success).toBe(true);
    expect(docs("qwen")?.success).toBe(true);
    for (const d of ["deepseek", "ark"]) {
      const r = docs(d);
      expect(r?.success, d).toBe(false);
      expect(JSON.stringify(r?.error?.issues)).toContain("documents");
    }
  });

  it("documents is declared per configured model (default false) and only where the dialect takes PDFs", async () => {
    const p = createOpenAICompatibleProvider({
      net: { fetch },
      endpoints: [
        {
          name: "q",
          baseUrl: `${server.url}/v1`,
          dialect: "qwen",
          models: [model("a", { vision: true, documents: true }), model("b")],
        },
        // 不经配置校验直接构造时也不会对不收 PDF 的方言声明 documents
        {
          name: "d",
          baseUrl: `${server.url}/v1`,
          dialect: "deepseek",
          models: [model("c", { vision: true, documents: true })],
        },
      ],
    });
    const caps = Object.fromEntries((await p.listModels()).map((m) => [m.id, m.capabilities]));
    expect(caps["q/a"]).toMatchObject({ vision: true, documents: true });
    expect(caps["q/b"]).toMatchObject({ vision: false, documents: false });
    expect(caps["d/c"]).toMatchObject({ vision: true, documents: false });
  });

  it("passes the kernel's secret reachability check and apiKeys values are redacted", () => {
    // The kernel's ExtensionHost runs the same check when loading an extension; a secret() inside an array element is refused at load
    expect(() => assertExtensionSecretsReachable(plugin)).not.toThrow();
    expect(
      extensionDeploymentSecretValues(plugin, {
        endpoints: [
          {
            name: "ds",
            baseUrl: "https://api.deepseek.com",
            dialect: "deepseek",
            models: [model("m")],
          },
        ],
        apiKeys: { ds: "sk-deepseek-secret-123" },
      }),
    ).toEqual(["sk-deepseek-secret-123"]);
  });
});
