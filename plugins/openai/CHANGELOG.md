# @capybara-hq/plugin-openai

## 0.1.0-rc.21

### Patch Changes

- b15fda6: Use kernel-managed API keys for isolated Anthropic, DeepSeek, OpenAI and OpenAI-compatible requests. Keep keyless endpoints unauthenticated. When no Anthropic model IDs are configured, look up the defaults in the model list.

## 0.1.0-rc.20

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.19

### Patch Changes

- b798a4c: Declare the `net.privateEndpoints` alias each plugin may be granted for its platform endpoint (`permissions.net.privateEndpoints`, core #1523): `object-store` for object-store-s3; `llm-gateway` for anthropic, openai, openai-compatible, ark, bailian and deepseek; `e2b` for device-e2b; `telegram-api` for telegram; `web-gateway` for jina. From the enforcing cutover, an operator's alias admits a plugin only when the plugin declares that alias name and its revision grant holds the key; the new key needs a new approval of a plugin that is not a bootstrap plugin. Requires plugin-sdk 0.1.0-rc.106 and a kernel that knows the field (0.1.0-rc.152 or later): an older kernel refuses the manifest.

## 0.1.0-rc.18

### Patch Changes

- 356636b: Drop retired `gpt-image-1.5` and `gpt-image-1-mini` from the OpenAI image model table (shut down on 2026-12-01) and add `gpt-image-2.6-sunburst` and `gpt-image-2.6-flare`.
- dd39284: Explain OpenAI permission requests in Chinese and English and route its API requests through the platform HTTP client.

## 0.1.0-rc.17

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.16

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.15

### Patch Changes

- cdf5a60: Declare the prompt cache per chat model. GPT-5.6 and later offer 30m and 12h lifetimes: `cacheTtl`
  1800 / 43200 maps to `prompt_cache_options.ttl` (never sent to earlier models), and the usage
  write split by tier maps to `cacheWriteByTtl`. Earlier models declare an implicit cache with no
  guaranteed lifetime.
- 12c390a: Move to plugin-sdk 0.1.0-rc.84, whose `ModelInfo.cache` replaces `capabilities.caching`. The models
  no longer report `caching`; the per-model cache declaration follows in the next changes.
  
  The cyberpunk theme drops its rule for the removed `status-bar` part, which the new host no
  longer knows.

## 0.1.0-rc.14

### Patch Changes

- a50be22: Requests carry a `prompt_cache_key` hashed from the org and the system prompt: the conversations of
  one agent keep sharing their cached prefix, and orgs sharing an API key never share cache entries.

## 0.1.0-rc.13

### Patch Changes

- 013c5c3: Stream tool call input: the Responses stream emits `tool_call_start` (keyed by `call_id`) and
  `tool_call_delta` events as function call arguments arrive; `message_complete` is unchanged.

## 0.1.0-rc.12

### Minor Changes

- c46a3de: Every deployment field (API key, API URL, organization, models, reasoning summary, image models)
  is org-overridable. Calls for an org use the org's whole effective config: an org copy without an
  API key fails with `auth` before any request and never falls back to the platform key, and an org's
  own API URL goes through the kernel's guarded network client. The platform may leave the key and
  models empty. Needs the SDK release with `configUrlFetch` and `platformOnly`.
  
  The `openai` SDK client reads no `OPENAI_*` host environment variable: the key, admin key,
  organization, project, webhook secret and base URL are always explicit, and `OPENAI_CUSTOM_HEADERS`
  (which the SDK merges into every request, even over the key) is dropped, so no host value reaches
  an org-chosen URL.

## 0.1.0-rc.11

### Patch Changes

- 75a00e4: Image generation: the `imageModels` deployment setting offers GPT image models (`gpt-image-1.5`, `gpt-image-1-mini`, `gpt-image-2`, `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare`) through `generateImage`, using `/v1/images/generations` and, with reference images, `/v1/images/edits`. Moderation rejections map to `refusal`.
  An unknown id in `imageModels` is ignored with a warning instead of failing the config; reference images must be PNG, JPEG or WebP; a response with fewer `b64_json` images than asked is a `server` error.

## 0.1.0-rc.10

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.9

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.8

### Patch Changes

- 4210a66: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.17 (the SDK with sandbox tiers) and
  @capybara-hq/plugin-model-fake 0.1.0-rc.17. sandbox-docker and sandbox-e2b drop their local tier
  types (`SandboxTier`, `TierLimits`, `TieredSandboxLimits`, `TieredSandboxProvider`) for the SDK's
  `SandboxLimits.tier`, `update` and `limitsApplyAt`. lark and slack label the approval state
  `skipped` (the person sent a message instead of deciding).

## 0.1.0-rc.7

### Patch Changes

- 202e2c0: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.14 and @capybara-hq/plugin-model-fake
  0.1.0-rc.14 (the new UI parts).

## 0.1.0-rc.6

### Patch Changes

- bd696b4: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.11, @capybara-hq/testing 0.1.0-rc.14,
  @capybara-hq/plugin-tools 0.1.0-rc.12 and @capybara-hq/plugin-model-fake 0.1.0-rc.11 (client
  extensions).

## 0.1.0-rc.5

### Patch Changes

- 70a5937: Official vendor icons: the Model Studio mark for Bailian, the Volcengine mark for Ark and the OpenAI
  Blossom for OpenAI, in place of the generic icon.

## 0.1.0-rc.4

### Patch Changes

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).

## 0.1.0-rc.3

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.2

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): a generic model-provider icon (no official OpenAI asset could be downloaded).

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
