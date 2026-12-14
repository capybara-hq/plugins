# @capybara-hq/plugin-connector-openapi

## 0.1.0-rc.20

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.19

### Minor Changes

- 1371b5c: Connector credentials only as kernel references (core#1519 P3.2): `auth()`'s one-use `secretRef`
  goes to `ctx.net.fetch`, which attaches the credential; the fallback that merged raw headers and
  query parameters from an older kernel's `auth()` is gone, so both now need
  `@capybara-hq/plugin-sdk` 0.1.0-rc.118 or newer (a kernel with connector credential references).
  The credential origin (connector-mcp `url`, connector-openapi `baseUrl`) is marked with the SDK's
  `credentialOrigin()`. An OpenAPI connection with credentials must set `baseUrl`. Both run on the
  real isolated tier in the isolated plugins workflow (tool calls with a bearer, an API key in a
  header or the query and an OAuth token refreshed once on a 401; a tool list larger than one page).

## 0.1.0-rc.18

### Minor Changes

- 1ffa813: The connectors accept brokered credential references: when the kernel's `auth()` returns a
  `secretRef`, every request passes it to `ctx.net.fetch`, which attaches the credential itself, so
  the plugin never holds the token or key. An older kernel's headers and query parameters are still
  merged for this release. The endpoint fields that may receive credentials are marked as the
  credential origin: MCP `url`, OpenAPI `baseUrl` (never `specUrl`); a connection with credentials
  to an OpenAPI service sets `baseUrl`. An asynchronous `onToolsChanged` that fails is logged.

## 0.1.0-rc.17

### Patch Changes

- 86d0769: Declare `permissions.personalCredentials`, so templates with personal credentials keep working
  once the kernel releases a linked personal credential only to a provider that declares it.

## 0.1.0-rc.16

### Patch Changes

- b8ac70c: Add an inline bilingual permission purpose to the `connector-openapi` extension manifest
  (`provides:connector@1`).

## 0.1.0-rc.15

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.14

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.13

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.12

### Minor Changes

- 0a75f1b: Every request to a connector endpoint (MCP requests; the OpenAPI document, its servers and the
  `baseUrl`) goes through the kernel's guarded `ctx.net.fetch` with the org the session serves, so
  internal endpoints are reachable only where a super admin allowed them for that org. Endpoints accept
  http and https; `ctx.net` decides at request time. A refusal is a `ToolError` that names the host.
  The deployment config `allowInsecureLoopback` is gone (the kernel's tests-only
  `net.allowInsecureLoopback` replaces it). Requires `@capybara-hq/plugin-sdk@^0.1.0-rc.29`.

## 0.1.0-rc.11

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.10

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.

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

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).

## 0.1.0-rc.4

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.3

### Patch Changes

- 25d3f32: The icon stays in color on dark backgrounds (only its dark parts lighten).

## 0.1.0-rc.2

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): the OpenAPI Initiative logo without lettering (source and date in the README).

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
