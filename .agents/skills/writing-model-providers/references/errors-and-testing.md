# Writing model provider extensions: Error mapping, timeouts and tests

Part of [SKILL.md](../SKILL.md).

## Error mapping

Always throw `ModelError(kind, message, { retryAfterMs?, cause })`. Decide only by the SDK exception class, the HTTP status and the structured error `type` / `code`; **never match message strings**. When `signal` has aborted, classify as `aborted` whatever was thrown.

| kind | Retryable | Typical source |
|---|---|---|
| `rate_limited` | yes | 429; fill `retryAfterMs` from `retry-after-ms` (ms) or `retry-after` (seconds / HTTP date) |
| `overloaded` | yes | anthropic 529 / `overloaded_error` |
| `server` | yes | 5xx; `api_error` / `server_error`; an unrecognized error event mid-stream |
| `timeout` | yes | SDK connection timeout, 408, `timeout_error` |
| `network` | yes | connection failure, stream cut off before the end event |
| `auth` | no | 401 / 403; `billing_error`; openai `insufficient_quota` (a 429, but retrying is useless) |
| `invalid_request` | no | other 4xx; **malformed tool arguments** (below); a 400 for a too-long prompt (anthropic has no dedicated type) |
| `context_overflow` | no | 413 / anthropic `request_too_large`; openai `context_length_exceeded` |
| `aborted` | no | aborted by the caller |

The kernel handles retryable errors (retry the primary once after `retryAfterMs`, default 1 s, honoured up to 5 minutes or the run's remaining deadline, whichever is shorter, skipping the same-model retry when the wait does not fit; then the agent's fallback model); non-retryable errors fail the run (`model.<kind>`). Misclassifying a request problem as retryable wastes retries and switches to the fallback; a transient failure as non-retryable fails a run that could have succeeded.

**Malformed tool arguments -> `invalid_request`**: when the tool input JSON fails to parse or isn't an object. If the SDK's streaming helper pre-parses tool input and wraps a failure in a generic exception (anthropic's `MessageStream`), don't use it: use the raw event stream (`create({ stream: true })`), accumulate the message yourself and `JSON.parse` it (both anthropic and openai `map-stream.ts` do this).

## `streamIdleTimeoutMs`

When more than the threshold passes between two stream events, the kernel's watchdog aborts and treats it as `timeout` (retryable). The threshold is `ModelInfo.streamIdleTimeoutMs`, else the kernel's `runtime.streamIdleMs` (default 60000).

- Ordinary chat models can leave it unset.
- Models whose reasoning phase may go long without events set it large: anthropic 300000 (5 minutes); openai per model from `models[].streamIdleTimeoutMs`.
- Too small treats long thinking as hung and retries; too large delays degradation on a real hang.

## Tests: fixture mode and live-API mode

Every provider runs `@capybara-hq/testing`'s conformance suite `describeModelProviderConformance(name, setup)` (streaming text, tool round trip, thinking replay, "declares a valid cache", caching, "cache ttl options", usage, mid-conversation system, abort). Both modes live in `test/conformance.test.ts`:

```ts
import { describeModelProviderConformance, startFakeModelServer } from "@capybara-hq/testing";
import { describe } from "vitest";
import { createMyProvider } from "../src/index.js";
import { myRoutes } from "./fixtures.js";

// Fixture mode: a local fake server replays the native protocol; CI runs this by default
describeModelProviderConformance("my (fixtures)", async () => {
  const server = await startFakeModelServer(myRoutes());
  return {
    plugin: "my-provider", // the extension name (checks vendor parameter key prefixes)
    provider: createMyProvider({ apiKey: "sk-fixture", baseUrl: server.url, /* … */ }),
    model: "my-model",
    expect: { thinking: true, caching: true }, // caching: true needs a declared `cache` the target can hit
    teardown: () => server.stop(),
  };
});

// Live-API mode: runs only when a key is set
const LIVE_KEY = process.env.CAPYBARA_TEST_MY_API_KEY;
describe.skipIf(!LIVE_KEY)("live", () => {
  describeModelProviderConformance("my (live)", async () => ({
    plugin: "my-provider", // the extension name (checks vendor parameter key prefixes)
    provider: createMyProvider({ apiKey: LIVE_KEY ?? "" }),
    model: "my-cheap-model",
    expect: { thinking: true, caching: true }, // caching: true needs a declared `cache` the target can hit
    cachePrefixTokens: 6000, // the stable prefix must exceed the model's minimum cacheable length
    teardown: async () => {},
  }));
});
```

- A provider that lists an embedding model sets `expect.embedding: { model, dimensions }` in the target (`dimensions` is one the model supports); the suite then runs the embedding cases (vector count and dimension via `validateEmbedResult`, input order, `inputType`, an out-of-range `dimensions` rejected).
- `startFakeModelServer(routes)`: `routes(req)` gets `{ path, body, headers }` and returns `{ status, json, headers? }` (normal / error), `{ status: 200, sse: [{ event?, data }], delayMs? }` (SSE) or `{ stall: true }` (headers only, for abort and the watchdog). `server.requests` records every request, so assert on the native body sent. Fixtures are handwritten in the provider's native format in `test/fixtures.ts` (see `sseMessage`, `errorJson` in `plugins/anthropic/test/fixtures.ts`); never record keys from real responses.
- The extension constructor must accept `baseUrl` so fixture mode can point at the fake server.
- Beyond the suite, write a case per row of the error mapping table (429 with `retry-after`, 529, 5xx, 401/403, 400, 413, a mid-stream error event, stream truncation, malformed tool arguments, network failure, abort, stalled-stream abort), and prefix unit tests for the request mapping (`test/map.test.ts`).
- Live-API mode: anthropic `CAPYBARA_TEST_ANTHROPIC_API_KEY` (runs `claude-haiku-5-5`); openai `CAPYBARA_TEST_OPENAI_API_KEY` and `CAPYBARA_TEST_OPENAI_MODEL`; openai-compatible `CAPYBARA_TEST_OAICOMPAT_BASE_URL` / `_API_KEY` / `_MODEL` / `_DIALECT` (`generic` / `deepseek` / `qwen` / `ark`; runs only when all four are set; optional `_VISION=1` / `_DOCUMENTS=1` enable the media cases). Native platform providers: deepseek `CAPYBARA_TEST_DEEPSEEK_API_KEY` (falls back to `CAPYBARA_TEST_OAICOMPAT_API_KEY`); bailian `CAPYBARA_TEST_BAILIAN_API_KEY` (optional `_REGION`, `_WORKSPACE_ID`, `_CHAT_MODEL`, `_EMBED_MODEL`); ark `CAPYBARA_TEST_ARK_API_KEY` (optional `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_CHAT_MODEL`, `_EMBED_MODEL`). Bailian and ark choose models from the live list when the model variables are unset. Verified against real APIs so far: anthropic (`claude-haiku-5-5`), DeepSeek (`deepseek-flash`, `deepseek-v4-pro`, dialect `deepseek`), openai (`gpt-5-nano`); native deepseek (`deepseek-flash`, 2026-11-08); bailian (`qwen3.8-max`, `qwen3.7-max`, embeddings `qwen3.7-text-embedding`, cn-beijing, 2026-11-08); ark (`doubao-seed-2-1-pro-260915`, embeddings `doubao-embedding-vision-251215`, cn-beijing, 2026-11-08); media on anthropic `claude-haiku-5-5` and openai `gpt-5-nano`; the ark dialect's image mapping is **not yet verified**. When unset, the test prints one "skipped" line. Keep keys in an env file outside the repository, load it only in the test command, never print it.
- **Run the live API before releasing**: CI has no keys, and fixtures only approximate the docs. Before every provider release, pass the conformance suite against the real API (especially thinking replay: openai reasoning items + message items with ids, anthropic signed thinking blocks, cache hits with top-level `cache_control`), and state the models in the release notes. Also after changing the request mapping or upgrading an SDK.
- Kernel-level tests drive runs with model-fake (`@capybara-hq/plugin-model-fake`), switched on in each new org first (a model provider is on only in the orgs that enabled it: `enableModelProviders(req, orgId, ["model-fake"])` from `@capybara-hq/testing`); its script syntax (`echo:`, `slow:<ms>:`, `stall`, `fail:<kind>`, `tool:<name>:<json>`, `long:<n>`, else `You said: …`) is documented in its package source (`src/script.ts`, [in core](https://github.com/capybara-hq/core/tree/main/plugins/model-fake)).
- Run from the repository root: `pnpm exec vitest run plugins/anthropic`.
