# Alibaba Cloud Model Studio (Bailian) models

Model provider (`model-provider@2`) for Alibaba Cloud Model Studio (Bailian) on DashScope's native
API (plain `fetch`, no vendor SDK).

## Config

| Field | Notes |
|---|---|
| `apiKey` | secret; required; org-overridable |
| `region` | default `cn-beijing`; org-overridable |
| `workspaceId` | Org-overridable. Use 1–63 lowercase letters, digits or hyphens. Start and end with a letter or digit. Positions 3 and 4 cannot both be hyphens. Required except in `us-east-1` and `cn-beijing`. Beijing defaults to `dashscope.aliyuncs.com`. |

The key is required, so a deployment without one shows the provider as needing configuration
rather than as failing to list its models. The platform may leave it empty for the organizations
to fill in (the kernel loads the extension with required overridable fields optional): each
organization following the platform then needs configuration and is never called, and an
organization copy brings its own key.

An organization that sets its own copy is resolved as a whole; the platform's key is never mixed
into it.

## Models

- Listing: the platform list `GET /api/v1/models` with page size 200 (the maximum), all pages, grouped
  by kind: chat, embedding, rerank, image / video generation, speech to text, text to speech. Chat,
  embedding and the bundled image generation models are callable.
- Only models served by the `aliyun-bailian` inference provider are listed. Third-party providers
  (MiniMax, Zhipu, Moonshot and others) were not activated on the test account, so they could not be
  verified and are left out.
- Embedding models come from a bundled table (the list carries no dimensions or batch sizes):
  `text-embedding-v4` (dimensions 2048 to 64, batch 10), `text-embedding-v3` (1024 to 64, batch 10),
  `text-embedding-v2` (fixed 1536, batch 25), `qwen3.7-text-embedding` (2560 to 256, batch 20) and
  `qwen3.7-text-embedding-flash` (1024 to 256, batch 25). An embedding model missing from the table
  is skipped with one warning.
- Chat uses text-generation for text models and multimodal-generation for vision models, with SSE;
  the endpoint is looked up per model and cached in `ctx.kv` for 24 hours. Parameters: `thinking`,
  `temperature`, `maxOutputTokens`. Prompt caching is explicit: a `cache_control` marker
  after the system prompt and on the last block of the history. Chat models with the list's `cache`
  feature declare a 5-minute cache (every hit restarts the 5 minutes, from 1024 tokens); Qwen4
  models also declare a 1-hour option (`cacheTtl: 3600` goes out as
  `parameters.prompt_cache_options: { ttl: "1h" }`; a top-level field is ignored) and report the
  written tokens by tier in `cacheWriteByTtl`. Whether a hit renews the 1-hour entry is not
  verified, so `refreshOnHit` is false for them. Usage `input_tokens` includes cached and
  cache-written tokens.

- Image generation models come from a bundled table (the list tags them `IG` but carries no sizes
  or limits); an `IG` model missing from it stays list-only. Sync multimodal-generation:
  `qwen-image-2.0` / `-pro` and their dated snapshots (n 1-6, up to 3 reference images, PNG) and
  `wan2.6-t2i` (n 1-4). Async text2image task, polled inside the call (1 s doubling to 5 s):
  `wan2.5-t2i-preview`, `wan2.2-t2i-plus` / `-flash`, `wanx2.1-t2i-plus` / `-turbo`,
  `wanx2.0-t2i-turbo` (n 1-4; the rewritten prompt comes back as `revisedPrompt`). `n` and
  `watermark: false` are always sent. Result URLs (signed OSS links, https `*.aliyuncs.com` only)
  are downloaded inside the call and returned as bytes; usage is per image (tokens 0). Content
  moderation (`DataInspectionFailed`, `IPInfringementSuspect`) is `refusal`; a task that returns
  fewer than `n` images fails (no top-up).

## Verified live (2026-11-18, cn-beijing): image generation

`wanx2.0-t2i-turbo` (async task, polling, download, actual prompt) through `generateImage`;
`qwen-image-2.0` with one reference image through the raw API (same shapes the fixtures use).

## Verified live (2026-11-08, cn-beijing)

Conformance suite (text, tools, parameters, thinking replay, caching, usage, image, abort) on
`qwen3.8-max` and `qwen3.7-max`, and embeddings on `qwen3.7-text-embedding`: 21 passed, 5 skipped
(documents, and image on the text model). Listing returned 373 models in two pages.

## Known limits

- Only `cn-beijing` was verified live; the other regions are unverified (no key).
- `max_tokens` does not cap thinking tokens on some models.
- The list route is rate limited (429); the endpoint cache keeps `stream` from calling it every time,
  and a cached endpoint is not invalidated if a model changes modality within 24 hours.
- `Throttling.AllocationQuota` is classified as `rate_limited`; a context overflow is recognised by
  the error message (a patch with a removal condition in `errors.ts`).
- Models are not checked for activation: a listed model the account has not activated fails on call.

## Icon

`icon.svg`: the Alibaba Cloud Model Studio (Bailian) product mark (owner: Alibaba Cloud), downloaded
on 2026-11-09 from the header logo of the official console, https://bailian.console.aliyun.com/
(https://img.alicdn.com/imgextra/i1/O1CN01IU2US71Ciicsi3Br3_!!6000000000115-55-tps-357-76.svg, the
same mark as the console's favicon); Alibaba Cloud publishes no separate square mark for the
product. It is a trademark of its owner, used only to identify the service this plugin connects
to; the plugin is not affiliated with or endorsed by the owner. The artwork is unchanged except for
removing editor metadata, inlining its colours and setting a square viewBox; only the mark is kept,
the wordmark is omitted, and it shows in colour on both light and dark backgrounds.
