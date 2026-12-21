# @capybara-hq/plugin-anthropic

## 0.1.0-rc.20

### Patch Changes

- b15fda6: Use kernel-managed API keys for isolated Anthropic, DeepSeek, OpenAI and OpenAI-compatible requests. Keep keyless endpoints unauthenticated. When no Anthropic model IDs are configured, look up the defaults in the model list.

## 0.1.0-rc.19

### Patch Changes

- bb8b0ce: Cancel catalog requests when the caller stops discovery, including Ark endpoint discovery and
  Anthropic model lookups during streaming. Return throttled Bailian image polls to the kernel
  with the retry delay instead of repeating them.
- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.18

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.17

### Patch Changes

- 99bf4e7: Declare the model metadata caches, delayed jobs, and transactional outbox effects used by these
  extensions, with English and Chinese purposes for permission review.

## 0.1.0-rc.16

### Patch Changes

- b798a4c: Declare the `net.privateEndpoints` alias each plugin may be granted for its platform endpoint (`permissions.net.privateEndpoints`, core #1523): `object-store` for object-store-s3; `llm-gateway` for anthropic, openai, openai-compatible, ark, bailian and deepseek; `e2b` for device-e2b; `telegram-api` for telegram; `web-gateway` for jina. From the enforcing cutover, an operator's alias admits a plugin only when the plugin declares that alias name and its revision grant holds the key; the new key needs a new approval of a plugin that is not a bootstrap plugin. Requires plugin-sdk 0.1.0-rc.106 and a kernel that knows the field (0.1.0-rc.152 or later): an older kernel refuses the manifest.

## 0.1.0-rc.15

### Patch Changes

- 4fd563c: Explain Anthropic permission requests in Chinese and English and route all Anthropic API requests through the platform HTTP client.

## 0.1.0-rc.14

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.13

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.12

### Patch Changes

- 937f213: Every model declares its prompt cache (`ModelInfo.cache`): explicit breakpoints, 5 minutes or 1
  hour, with the per-model minimum cacheable length. `ModelRequest.cacheTtl: 3600` puts `ttl: "1h"` on
  every `cache_control` the request sends, and the usage's per-TTL write split is reported as
  `cacheWriteByTtl`. The model cache key in `ctx.kv` moves to `models:v5:`.
- 12c390a: Move to plugin-sdk 0.1.0-rc.84, whose `ModelInfo.cache` replaces `capabilities.caching`. The models
  no longer report `caching`; the per-model cache declaration follows in the next changes.
  
  The cyberpunk theme drops its rule for the removed `status-bar` part, which the new host no
  longer knows.

## 0.1.0-rc.11

### Patch Changes

- d9101ee: The provider streams a tool call's input as it arrives: `tool_call_start` at the `tool_use` block
  and a `tool_call_delta` per `input_json_delta` fragment (streaming tool input contract, SDK
  0.1.0-rc.81); `message_complete` is unchanged.

## 0.1.0-rc.10

### Minor Changes

- 86aaf90: The API key, API URL and models are org-overridable; `serverFallbacks` is platform-only and read
  from the platform's config at call time. Calls for an org use the org's whole effective config: an
  org copy without an API key fails with `auth` before any request and never falls back to the
  platform key, and an org's own API URL goes through the kernel's guarded network client. The
  platform may leave the key empty. The model cache in `ctx.kv` is keyed by endpoint
  (`models:v4:<sha256(baseUrl)>:<id>`), so an org's endpoint never writes entries other orgs read.
  Needs the SDK release with `configUrlFetch` and `platformOnly`.

## 0.1.0-rc.9

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.8

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.7

### Patch Changes

- 4210a66: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.17 (the SDK with sandbox tiers) and
  @capybara-hq/plugin-model-fake 0.1.0-rc.17. sandbox-docker and sandbox-e2b drop their local tier
  types (`SandboxTier`, `TierLimits`, `TieredSandboxLimits`, `TieredSandboxProvider`) for the SDK's
  `SandboxLimits.tier`, `update` and `limitsApplyAt`. lark and slack label the approval state
  `skipped` (the person sent a message instead of deciding).

## 0.1.0-rc.6

### Patch Changes

- 202e2c0: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.14 and @capybara-hq/plugin-model-fake
  0.1.0-rc.14 (the new UI parts).

## 0.1.0-rc.5

### Patch Changes

- bd696b4: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.11, @capybara-hq/testing 0.1.0-rc.14,
  @capybara-hq/plugin-tools 0.1.0-rc.12 and @capybara-hq/plugin-model-fake 0.1.0-rc.11 (client
  extensions).

## 0.1.0-rc.4

### Patch Changes

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).

## 0.1.0-rc.3

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.2

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): the Anthropic symbol from the Anthropic press kit (source and date in the README).

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
