---
name: writing-model-providers
description: 'Use when creating or modifying a model-provider@2 extension (e.g. plugins/anthropic, plugins/openai, plugins/openai-compatible): contract, embeddings, org-bound config and configUrlFetch, parameter declarations, dialects, append-only request mapping, opaque replay, media blocks, usage, error mapping, no retries, and conformance or live tests.'
---

# Writing model provider extensions

General extension authoring (manifest, config, ctx, multi-replica rules, dual-replica tests) is in `.agents/skills/writing-extensions`; this skill covers what is specific to `model-provider@2`. Reference implementations: `plugins/anthropic` (Messages API), `plugins/openai` (Responses API), `plugins/openai-compatible` (Chat Completions + dialect presets; a bootstrap plugin every deployment installs). The deterministic scripted model `model-fake` stays in core and is used here from npm as `@capybara-hq/plugin-model-fake` (devDependency, for kernel-level tests). The kernel side (capability gating, media limits and placeholders, append-only history and opaque replay as the runtime enforces them, retries and fallback) is core's: [writing-model-providers in core](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-model-providers).

## Contract: `model-provider@2`

The types are in `@capybara-hq/plugin-sdk` (`model.ts`). The manifest has `provides: [MODEL_PROVIDER_EXTENSION_POINT_V2]` (`model-provider@2`), and `setup` calls `ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider)`:

```ts
interface ModelProvider {
  listModels(opts?: ModelCallOptions): Promise<ModelInfo[]>;
  /** The event sequence must end with exactly one message_complete; on error, throw ModelError. */
  stream(req: ModelRequest, opts: { signal: AbortSignal } & ModelCallOptions): AsyncIterable<ModelStreamEvent>;
  /** Only on a provider that lists `embedding` models. */
  embed?(req: EmbedRequest, opts: { signal: AbortSignal } & ModelCallOptions): Promise<EmbedResult>;
}
```

- `ModelRequest`: `model`, `system` (`{ text, cache }[]`, stable content first, a cache breakpoint after blocks with `cache: true`), `messages` (user / assistant / mid-conversation `system`), `tools`, optional `toolChoice` (`"auto"` / `"none"`), `maxOutputTokens`, `params` (already processed by the kernel against the model's declarations: undeclared / invalid entries dropped, defaults filled in), optional `purpose` (`"compaction"` for a conversation summary call; informational: ignore it and never forward it to the vendor API, so map the request field by field instead of spreading `req` into the native body).
- `toolChoice: "none"`: in the wrap-up call at the step limit the kernel still sends `tools` (some providers require them when the history has tool calls, and it keeps the cache prefix stable), but the model must not call tools. Map it to the native field (anthropic `tool_choice: {type: "none"}`, OpenAI Responses / Chat Completions `tool_choice: "none"`); `"auto"` / absent is not sent, nor when `tools` is empty; a provider that cannot do this must guarantee no `tool_call`. The same `toolChoice: "none"` serves the in-context summary, so the native field must keep the cache prefix: a live probe (a normal turn, then the summary-shaped request with `"none"`: does it read the turn from the cache?) decides. Where the service renders `tool_choice: "none"` without the tool definitions (DashScope: bailian and the `qwen` dialect; DeepSeek: deepseek and the `deepseek` dialect; live 2026-11-28), the field is not sent and the stream mapping drops every tool call (no `tool_call_start` / `tool_call_delta`, no `tool_call` block, stop reason `end_turn`, the text kept); anthropic, openai and ark keep the prefix with the native field. A model with `capabilities.tools` false gets neither tools nor `toolChoice`, so a model that can call tools must declare `tools: true`.
- `ModelStreamEvent`: `text_delta`, `thinking_delta`, and finally exactly one `message_complete { content, stopReason, usage }`. The deltas concatenated equal the text in `content`. A truncated stream (no provider end event) must throw (usually `network`); it **must not** send `message_complete` with half the content.
- `ContentBlock`: `text`, `thinking`, `tool_call`, `tool_result`, and `image` / `document` (user messages only, see "Media blocks"); `text`, `thinking` and `tool_call` may carry `opaque`.
- `ModelInfo`: `contextWindow`, `maxOutputTokens`, `capabilities` (`tools` / `vision` / `reasoning` / `midConversationSystem` / optional `documents`; effort is not a capability but the standard `effort` knob in `parameters`), optional `cache` (`ModelCacheInfo`, the prompt-cache declaration: mechanism, supported TTLs, minimum tokens, whether a hit is guaranteed; absent = the model has no cache; replaces the old `capabilities.caching`), optional `streamIdleTimeoutMs`, and required `parameters` (may be empty). The kernel caches `listModels`; on failure it skips that provider and logs.
- Check errors with `isModelError(e)` / `isRetryableKind(kind)` (duck typing), never `instanceof ModelError`: an extension may bundle another copy of the SDK.

- `ModelInfo.kind` (`ModelKind`: `chat` default, `embedding`, `rerank`, `image_generation`, ...; absent means `chat`). The chat-only fields (`contextWindow`, `maxOutputTokens`, `capabilities`, `parameters`) stay required for every kind. A model with `kind: "embedding"` sets `embedding: { dimensions: number[], defaultDimensions, maxInputTokens, maxBatch }`, and the provider then implements `embed`.

No mutable in-process state: caches such as model info go in `ctx.kv` with a TTL (anthropic's `models:v5:<sha256(baseUrl)>:<id>`, 3600 seconds; bump the version when the ModelInfo shape changes); accumulators within one call are local variables.

## Embedding models (`embed`)

A provider that lists `kind: "embedding"` models implements `embed(req, opts)`: `req` is `{ model, input: string[], dimensions?, inputType?: "query" | "document" }` and the result `{ vectors: number[][], usage: { inputTokens } }` with one vector per input in input order.

- `dimensions` is one of the model's `embedding.dimensions` (the default when absent); map it to the native field only for models whose dimensions are adjustable. Respect `maxBatch` (the kernel splits batches) and map `inputType` to the native query / document distinction where the API has one.
- Check your own output with the SDK's `validateEmbedResult(req, info, res)` (wrong vector count, wrong dimension, non-finite number) in tests; the kernel applies it too.
- Errors follow the same `ModelError` table and the no-retry rule as `stream`.
- A provider with no embedding model does not define `embed`.

## Native protocol: the official SDK, not a compatibility layer

- Each provider calls its **native API** with its **own official SDK** (Anthropic -> `@anthropic-ai/sdk` Messages API; OpenAI -> `openai` Responses API). No LangChain chat model wrappers, and no other vendors' models through an "OpenAI-compatible" API (`openai-compatible` is only for services offering nothing but Chat Completions, such as DeepSeek, Qwen, vLLM): compatibility layers lose thinking signatures, encrypted reasoning items and cache breakpoints, and hide real error types.
- Model capabilities follow the native API: from the Models API where it exists (anthropic), else from deployment config (openai's `models[]` carries `contextWindow` / `maxOutputTokens` / `reasoning` / `vision`).

## Usage semantics (`ModelUsage`)

The three kinds of input don't overlap; the kernel uses their **sum** for context estimates and compaction:

- `inputTokens`: **uncached** input (neither read from nor written to the cache), not the total;
- `cacheReadTokens`: read from the cache; `cacheWriteTokens`: written to the cache by this call;
- Total input = `inputTokens + cacheReadTokens + cacheWriteTokens`.
- When the provider's input count includes the cached part, **subtract it first**: openai `inputTokens = input_tokens − cached_tokens − cache_write_tokens` (floor 0); anthropic's `input_tokens` already excludes cache reads and writes.

## No retries inside the extension

SDK clients always use `maxRetries: 0`. Retrying, waiting, degrading and step resets are the kernel's; retrying inside the extension stacks waits, bypasses the kernel's wait cap (5 minutes or the run's remaining deadline) and makes the logged model calls disagree with real requests. Don't set your own request timeout to cover idle streams either; that is the kernel watchdog's job.

## Model or gateway patches live only in the extension, with a removal condition

Special handling for one model or gateway (a parameter that 400s on some models, a field needing a special value, an unsupported header) goes **only in that extension**, keeping the kernel and SDK provider-neutral. Comment every patch in place with:

1. What it patches (which model / gateway, what symptom);
2. **When it can be removed** (provider fix, model retirement, an SDK version).

Examples: anthropic sends only `tool_choice: {type: "none"}`, not `any` / `tool` (these 400 on current models; remove once supported); thinking uses `display: "summarized"` (current models default to `omitted`). A patch that says only "workaround" stays forever.

## References

| Reference | When to open |
|---|---|
| [references/config-and-parameters.md](references/config-and-parameters.md) | `ModelCallOptions` per-call config, `configUrlFetch`, host env isolation, `ModelInfo.parameters` standard knobs, and `openai-compatible` dialect presets |
| [references/mapping-and-media.md](references/mapping-and-media.md) | Append-only `buildRequest` and caching rules, opaque thinking/reasoning replay, and `image`/`document` media block mapping and limits |
| [references/errors-and-testing.md](references/errors-and-testing.md) | `ModelError` classification table, malformed tool JSON handling, `streamIdleTimeoutMs`, conformance suite, `startFakeModelServer` fixtures, and `CAPYBARA_TEST_*` live tests |

## New provider extension checklist

1. Create the plugin (`@capybara-hq/plugin-<name>`) per `.agents/skills/writing-extensions` and `.agents/skills/writing-plugins`, depending on the official SDK and `@capybara-hq/plugin-sdk`, with devDependency `@capybara-hq/testing`.
2. Deployment config: `apiKey` with `secret(...)`, optional `baseUrl`, the model list; SDK client `maxRetries: 0`. Every model from `listModels` carries `parameters`, run through `assertValidDeclarations` in tests.
3. `map-request.ts` (pure, append-only), `map-stream.ts` (raw event accumulation, opaque, usage), `errors.ts` (per the table).
4. Fixture-mode conformance + error mapping cases + mapping prefix tests; live-API mode passing locally.
5. A README with a config example; `pnpm changeset` (new plugin: minor).
