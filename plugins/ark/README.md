# Volcengine Ark models

Model provider (`model-provider@2`) for Volcengine Ark chat, embedding and image generation models
on the data plane (`https://ark.<region>.volces.com/api/v3`). Chat uses the official `openai` SDK (Chat Completions);
model discovery, embeddings and images use the platform HTTP client. The kernel signs endpoint discovery requests.

## Config

| Field | Notes |
|---|---|
| `apiKey` | secret; required; org-overridable |
| `region` | `cn-beijing` (default) or `cn-shanghai`; org-overridable |
| `management.accessKeyId`, `management.secretAccessKey` | optional, advanced; both secret, so an organization's copy starts without the pair; org-overridable; list custom `ep-` endpoints |

The key is required, so a deployment without one shows the provider as needing configuration
rather than as failing to list its models. The platform may leave it empty for the organizations
to fill in (the kernel loads the extension with required overridable fields optional): each
organization following the platform then needs configuration and is never called, and an
organization copy brings its own key.

An organization that sets its own copy is resolved as a whole: only its values count, so the
platform's key and management keys never sign an organization's call. A copy without a key fails
with `auth` before any request.

## Models

- Listing: `GET /api/v3/models` with the API key returns limits, effort levels, thinking support
  and modalities; models are not activation-aware, so a listed model the account has not activated
  fails with `invalid_request` when called.
- With optional management keys, the kernel signs each `ListEndpoints` call. The plugin
  adds each running chat inference endpoint as a model with id `ep-...`; kind, limits and
  parameters come from its foundation model. Use an IAM sub-user with read-only Ark access such as `ArkReadOnlyAccess`. The plugin never receives the key pair. Stopped, embedding
  and custom-model endpoints are skipped. If discovery fails, Ark logs the broker’s fixed reason
  and returns only the data-plane models. Cancellation stops the entire listing.
- `ep-` endpoint ids skip the DeepSeek-only `reasoning_content` replay rule, since a call has no
  endpoint-to-model mapping during streaming. Ark accepted the absence live;
  multi-turn tool use through a DeepSeek endpoint may still be refused with a 400.
- Chat uses `max_completion_tokens`; encrypted reasoning content (`encrypted_content`) is replayed
  opaquely. Models with Ark's implicit context cache (the list's `features.cache`, else `deepseek-*`) declare
  an implicit, non-guaranteed `cache` with the model's minimum cacheable prefix (1024 tokens unless
  `src/tables.ts` knows better); there is no lifetime to choose and no cache writes are reported.
- Embeddings use `/embeddings/multimodal`, which fuses all inputs of a request into one vector, so
  the provider sends one input per call (batch 1, sequential). Dimensions are 1024 or 2048
  (default 2048) for `doubao-embedding-vision-250615` and `-251215`.

- Image generation (Seedream) uses `POST /api/v3/images/generations`. The list marks image models
  (`domain: ImageGeneration`) but gives no sizes, so the facts come from a family table
  (`src/tables.ts`): 5.5, 5.0 pro / flash / lite, 4.5, 4.0; any other image model is listed but not
  callable. Sizes are fixed pixel `WxH` lists inside each family's pixel range (default
  2048x2048), one image per call (`maxImages` 1: Ark has no `n`, and group generation may return
  fewer), reference images as data URLs (10 or 14 per family), `response_format: b64_json` and
  `watermark: false` always (no config option). Usage reports Ark's `output_tokens` and the image
  count. Content moderation codes map to `refusal`.

## Verified live (2026-11-08, cn-beijing)

Conformance suite on `doubao-seed-2-1-pro-260915` with embeddings on `doubao-embedding-vision-251215`
(`encrypted_content` replay included), and on `deepseek-v4-flash-ga-260731` (caching included). With
the management keys, three endpoints were listed and a chat call to one answered. On 2026-11-18
one 1024x1024 image on `doubao-seedream-5-0-flash-260915` (JPEG, base64), and the pixel range
errors of 5.5, 5.0 pro, 5.0 flash and 4.0 (`20260415`).

## Known limits

- The 429 and 403 structured code names come from Ark's published list and were not reproduced
  live; a prompt over the context window maps to `invalid_request`.
- An endpoint over an embedding model not in `/models` is skipped with a warning.
- A stream that ends without a usage chunk completes with zero usage and a warning.

## Icon

`icon.svg`: the Volcengine mark (owner: Volcengine), downloaded on 2026-11-09 from
the header logo of the official Ark product page, https://www.volcengine.com/product/ark
(https://lf3-static.bytednsdoc.com/obj/eden-cn/shayvw_lmjsvc/ljhwZthlaukjlkulzlp/logo-theme-light.svg,
the same mark as the site's favicon); Ark has no product mark of its own on the page, so this is the
vendor's. It is a trademark of its owner, used only to identify the service this plugin connects
to; the plugin is not affiliated with or endorsed by the owner. The artwork is unchanged except for
removing editor metadata, inlining its colours and setting a square viewBox; only the mark is kept,
the wordmark is omitted, and it shows in colour on both light and dark backgrounds.
