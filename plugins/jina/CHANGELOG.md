# @capybara-hq/plugin-jina

## 0.1.0-rc.18

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.17

### Patch Changes

- af00363: The reader (`web-fetch@1`) keeps the Jina API key in the kernel when jina runs isolated, as search
  already does: a second credential placement, `reader` (`web-fetch.fetch`, a Bearer token on POST
  requests under the reader URL), and the reader claims one reference per request instead of
  reading the key. `configured` accepts the key's presence. Requires `@capybara-hq/plugin-sdk` 0.1.0-rc.121 and kernel 0.1.0-rc.174 or later (the
  `web-fetch.fetch` operation, core 3.3a prerequisites).
- 1606baf: `readerUrl` is platform-only, like `searchUrl`: when jina runs isolated, the kernel places a
  platform API key only on a URL the platform chose, so with an org-overridable reader URL the
  reader's key placement was refused and an isolated page read failed. An organization can still
  save its own API key; it can no longer point the reader at another endpoint.

## 0.1.0-rc.16

### Patch Changes

- 1371b5c: The `apiKey` character rule (printable ASCII without spaces, same message) is a refinement instead
  of a regex: a regex becomes a JSON Schema `pattern`, outside the isolated tier's config subset,
  which forced the plugin into full access (`execution.config.unsupported`). Its web search runs
  isolated in the isolated plugins workflow, with the platform key placed by the kernel.

## 0.1.0-rc.15

### Patch Changes

- c48f676: Prepare web search for isolation. `searchUrl` is now platform-only, so an organization can no
  longer override it (it can still override the API key and the reader URL). A reviewed credential
  placement (`permissions.credentialPlacements`) lets the kernel attach the API key as a Bearer token
  to GET requests under the search URL. An isolated revision claims that reference and never reads
  the key. The in-process path is unchanged.

## 0.1.0-rc.14

### Patch Changes

- b798a4c: Declare the `net.privateEndpoints` alias each plugin may be granted for its platform endpoint (`permissions.net.privateEndpoints`, core #1523): `object-store` for object-store-s3; `llm-gateway` for anthropic, openai, openai-compatible, ark, bailian and deepseek; `e2b` for device-e2b; `telegram-api` for telegram; `web-gateway` for jina. From the enforcing cutover, an operator's alias admits a plugin only when the plugin declares that alias name and its revision grant holds the key; the new key needs a new approval of a plugin that is not a bootstrap plugin. Requires plugin-sdk 0.1.0-rc.106 and a kernel that knows the field (0.1.0-rc.152 or later): an older kernel refuses the manifest.

## 0.1.0-rc.13

### Patch Changes

- 8968973: Explain Jina permission requests in Chinese and English and route search and reader requests through the platform HTTP client.

## 0.1.0-rc.12

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.11

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.10

### Minor Changes

- 07a4b08: The API key moves from the org config into the deployment config as an overridable secret: the
  platform may set a shared key or leave it empty, and an org saves its own copy through the
  overrides. `searchUrl` and `readerUrl` are read per call from the effective config; an org's own
  URL goes through the guarded client.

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

- 25d3f32: The icon stays in color on dark backgrounds.

## 0.1.0-rc.1

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): the Jina logo from jina.ai (source and date in the README).
