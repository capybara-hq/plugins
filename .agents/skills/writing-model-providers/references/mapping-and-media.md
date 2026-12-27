# Writing model provider extensions: Request mapping, opaque replay and media blocks

Part of [SKILL.md](../SKILL.md).

## Request mapping is append-only

The kernel guarantees the history sent to the model is append-only: an earlier request's message sequence is a prefix of a later one's (which is also what makes prompt cache hits possible). The mapping must preserve this:

- **Each message's mapping depends only on itself and request-level settings** (the model and its attributes, the request's `tools` and `params`), **never on other messages**: no lookahead, no reordering, no merging or splitting of sent messages. Write it as a pure `buildRequest(req)` and unit test that "the mapping of request A is a prefix of the mapping of A plus new messages (request-level settings unchanged)". Example: with tools and thinking enabled, the DeepSeek dialect fills an empty `reasoning_content` into history turns without thinking from this model; that depends on request-level tools / thinking only.
  - Cost: when request-level settings change between requests (tools appear, thinking switches), earlier turns serialize differently, the provider's prefix cache is invalidated before the change and input is billed again; correctness is unaffected.
- Mid-conversation `system` messages: use a native representation that needs no surrounding context (openai: an in-place `developer` input item, `midConversationSystem: true`); if the native form has placement rules needing lookahead, **don't use it**: convert in place to a user text block `"[system] " + text` and report `midConversationSystem: false` (anthropic). The same when the API accepts the native form but the model does not keep it in position: DeepSeek takes `role: "system"` anywhere yet reads mid-conversation ones out of order, so the deepseek dialect sends `[system]` user turns (a live test pins it).
- Provider-private blocks (thinking, reasoning items) are replayed as they are; ones that can't be replayed are dropped whole.
- Cache TTL and usage: `ModelRequest.cacheTtl` (seconds, one of the model's declared `cache.ttlOptions`) is mapped to the vendor's option only where the model declares more than one TTL; `ModelUsage.cacheWriteByTtl` reports cache writes per TTL when the vendor splits them (zero entries left out).
- History caching: prefer a mechanism that leaves sent bytes alone. anthropic uses the automatic top-level `cache_control` (not added when system already used all 4 breakpoints); `cacheTtl: 3600` puts `ttl: "1h"` on every `cache_control` it sends, and `usage.cache_creation` becomes `cacheWriteByTtl`; openai, DeepSeek and Ark cache prefixes automatically (openai and Ark get a stable `prompt_cache_key`). A marker on "the last block of the last message" moves next turn and changes the sent bytes of that block, so use it only where the vendor documents it for multi-turn caching, has no automatic alternative, and a live test shows the next turn reading the whole earlier history: DashScope (bailian, the openai-compatible `qwen` dialect), whose explicit and implicit caches exclude each other per request and whose cache matches the rendered prompt rather than the JSON (live 2026-11-27). The moving marker is the only allowed difference; prefix tests compare the mappings without it.
- Parameters the model doesn't support are neither declared nor sent: anthropic declares `thinking` only for models the Models API reports as supporting adaptive thinking, and takes `effort` levels from the per-level `supported`.

## Opaque replay: only to the same provider and model

`opaque = { provider, model, data }` is provider-private data (Anthropic thinking blocks and signatures, OpenAI reasoning items with `encrypted_content`, the output item ids of function_call and message).

- When producing it, `data` stores the native block as is, `provider` is the extension name, and `model` is **the model id the next turn will accept it under**:
  - openai uses the **request's** model id (the response's `model` is a dated snapshot name that would never match);
  - anthropic uses the response's `model`; when **server-side refusal fallback** (`fallbacks: "default"`) produces a `fallback` block, the thinking / tool opaque of the whole message is relabeled with `fallback.to.model`, or replaying to the original model fails signature validation.
- On replay, put it back only when `opaque.provider === this extension && opaque.model === req.model && data != null`; otherwise a thinking block is dropped whole and a tool call degrades to a plain call without private fields (openai drops the output item id). Blocks from other models after a model switch or fallback are normal.
- openai reasoning models require a replayed reasoning item to **immediately precede the output item it produced**: a text block's opaque stores the message item's `id` (and `phase`); when a reasoning item was replayed in the same assistant message, the text is replayed as the original message item (`{ type: "message", id, role: "assistant", status, content: [output_text] }`); otherwise no id (a lone msg_ id is rejected). Fixtures enforce this, but **it has not yet been verified against the real API**; see "Run the live API before releasing".

## Media blocks (`image` / `document`)

User messages may contain `image` (png / jpeg / gif / webp) and `document` (`application/pdf`, `text/plain` / `text/markdown` / `text/csv`), with `source` `{ kind: "base64", data }` and an optional `name`.

- **The gate is the kernel's**: a model gets `image` only with `vision: true` and `document` only with `documents: true` (then `text/*` also arrives as documents); otherwise the kernel substitutes a placeholder or inline text. So **declarations must be accurate**: per the official docs or the Models API, with source and date in a comment. anthropic: the Models API's `image_input` / `pdf_input`; openai: deployment config `models[].vision` / `documents` (default false); openai-compatible: the endpoint model's `vision` / `documents` (default false), and `documents` only on dialects whose Chat Completions accepts PDF (`pdfInput`: generic, qwen; deepseek / ark config validation rejects it).
- **Media limits are the kernel's too**: at most 20 images per request, PDFs over 100 pages, `text/*` over 50 000 characters, a block over `MEDIA_LIMITS` (images 5 MiB, documents 32 MiB decoded), or the request's media over `attachments.requestMediaBytes` are replaced or truncated before you see them. If the provider still rejects a media request with `invalid_request` / `context_overflow`, map it faithfully: the kernel then excludes those attachments in later requests. Never drop blocks or retry yourself.
- **`ref` never reaches the extension**: the kernel resolves stored references into `base64` when building the request. Receiving a `ref` is a kernel bug: throw `ModelError("invalid_request", …)` (not retryable), never drop it silently.
- **Mapping** (looks only at the block itself):

| Extension | Image | PDF | `text/*` |
|---|---|---|---|
| anthropic | `{type:"image", source:{type:"base64", media_type, data}}` | `{type:"document", source:{type:"base64", media_type:"application/pdf", data}, title?}` | `{type:"document", source:{type:"text", media_type:"text/plain", data:<UTF-8 text>}, title?}` |
| openai (Responses) | `input_image`, `image_url: "data:<type>;base64,…"`, `detail: "auto"` | `input_file`, `file_data` as a data URL, `filename` (with a `.pdf` suffix added) | `input_text`: `[Attached file "<name>" (<type>)]` + newline + text |
| openai-compatible (Chat Completions) | `{type:"image_url", image_url:{url:<data URL>}}` | `{type:"file", file:{filename, file_data}}` (only `pdfInput` dialects) | a text part, written the same as openai |

  When the API accepts only PDF documents, `text/*` is decoded as UTF-8 with a first line giving the file name and type. An openai-compatible user message with only text stays a string joined with `"\n\n"` (byte-identical to before media, compatible with services rejecting content arrays); the parts array is used only with images / PDFs.
- **No media in assistant messages**: model output is only text / thinking / tool calls.
- The conformance suite has "user message with image" (only when the model declares `vision`) and "user message with PDF / text document" (only with `documents`). `@capybara-hq/testing` generates the samples (a 64×64 solid red PNG, a one-page PDF with one word; `MEDIA_SAMPLES`, `isPngBase64`, `pdfSampleWord`), and the fixture server reads the answer from them, so a wrong mapping fails.
