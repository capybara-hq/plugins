# Writing model provider extensions: Org-bound config, parameters and dialects

Part of [SKILL.md](../SKILL.md).

## Org-bound config: `ModelCallOptions` and per-call config

Model calls are made for an organization. `listModels(opts)`, `stream(req, opts)` and `embed(req, opts)` receive `opts.orgId` and `opts.config`: the extension's **effective deployment config for that org**, i.e. the platform's deployment config with the org's own copy of the overridable fields applied, or the platform's config (equal to `ctx.config`) while the org follows it. Both are optional in the type so older providers compile; the kernel always passes them.

- Every deployment field is overridable by default (typically `apiKey`, `baseUrl`); `platformOnly(...)` marks what only the super admin sets. There is no `orgAccess`, `readonly` or `x-org`.
- **Read overridable fields from `opts.config`, never from `ctx.config`**, in `listModels`, `stream` and `embed`. The platform may leave a required field empty, so parse `ctx.config` leniently in `setup` (a `partial()` schema with `safeParse`; `plugins/deepseek`: `CallConfig`) and parse `opts.config ?? ctx.config` strictly once per call. Build the SDK client per call (or cache by the key and base URL in `ctx.kv` with a TTL), never in a module-level variable.
- An org's per-call config never carries an overridable platform secret from the setup config: resolve `opts.config` as a whole and fall back to the setup defaults only when it is absent (never field by field).
- Never send a platform-only (hidden) secret to an endpoint taken from an overridable field: an org could point that endpoint at a server it controls.
- **An org's own URL goes through `configUrlFetch(ctx.net, { url: <per-call baseUrl>, platform: <ctx.config baseUrl, read at call time>, orgId: opts.orgId })`** (SDK; `capybara-plugin check` rule `plugin-org-url-net` requires it for every overridable URL field). It returns the global `fetch` for the platform's own URL and otherwise `ctx.net.fetch` bound to the org, so the kernel's network rules apply (https to public addresses; internal endpoints and plain http only where a super admin allowed them for that org). Hand the result to the vendor SDK's `fetch` option. Reference: `plugins/deepseek` (`resolve` in `src/index.ts`). Detect a refusal with `isNetDeniedError` (by name, also as the SDK error's `cause`) and map it to `ModelError` kind `invalid_request` with a message that names the host (`e.host`), never the full URL, its query or headers. Unit tests inject the fetch (`netFetch` in the factory) and cover a refused private address; kernel tests whose org URL is a fake server on loopback set the kernel config `net.allowInsecureLoopback: true`.
- **Host environment variables must never reach an org URL**: vendor SDKs read the process environment (`OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `ANTHROPIC_CUSTOM_HEADERS`, ...) and would send those values to a host an org chose. Build the client so none of it applies: the anthropic plugin nulls the names listed in `ANTHROPIC_CUSTOM_HEADERS` in `defaultHeaders` and passes `authToken: null` against `ANTHROPIC_AUTH_TOKEN`; the OpenAI-SDK plugins (openai, openai-compatible, deepseek, ark) build every client with the shared `isolatedOpenAI()` helper in their `src/openai-client.ts` (explicit `organization: null`, `project: null`, `webhookSecret: null`, `adminAPIKey: null`, and `defaultHeaders` reset so `OPENAI_CUSTOM_HEADERS`, which can replace Authorization, is dropped). Test it with the env var set (`plugins/openai/test/host-env.test.ts`).
- Model ids and parameter declarations may depend on the config (an org's own endpoint may serve other models), so `listModels` must use `opts.config` too.

## Parameter declarations (`ModelInfo.parameters`)

A model declares the parameters it supports; agents' `modelParams` / `fallbackParams` are validated against them, the request carries `req.params`, and the extension maps them to the native request. **Adding a parameter changes only the extension**: the web agent form renders controls from the declarations (`label` / `description`).

```ts
interface ModelParameter {
  key: string;                       // a standard knob name, or "<plugin name>.<name>"
  standard?: "effort" | "thinking" | "temperature" | "maxOutputTokens"; // required for standard knobs and equal to key; vendor parameters must not set it
  schema: ParamSchema;               // a restricted JSON Schema subset
  default?: ParamValue;              // must satisfy schema
  label: { zh: string; en: string }; // both required, non-empty
  description?: { zh: string; en: string };
}
```

- **The schema is one of**: `{ type: "string", enum: [...] }`, `{ type: "string", maxLength? }`, `{ type: "boolean" }`, `{ type: "number" | "integer", minimum?, maximum? }`.
- **Keys**: standard knobs are `effort` / `thinking` / `temperature` / `maxOutputTokens`; vendor parameters are `<plugin name>.<name>` with the prefix exactly the extension name (`openai-compatible.xxx`). Violations make the provider unavailable at load (`assertValidDeclarations` throws).
- **Standard knobs** (uniform across the platform, portable across models / fallbacks):

| Knob | schema | Semantics |
|---|---|---|
| `effort` | `string` enum, a subset of `low|medium|high|xhigh|max` | Thinking depth; the levels are the model's |
| `thinking` | `string` enum, a subset of `off|on|summarized` | `off` disables, `on` enables, `summarized` enables and returns a thinking summary |
| `temperature` | `number` (may have a range) | Sampling temperature |
| `maxOutputTokens` | `integer` (may have a range) | Maximum output tokens; overrides `runtime.maxOutputTokens` (capped at the model limit) |

- **Declare a default only when it equals the provider API's own default**, so "unset" and "set to the default" behave the same; when it varies by model or can't be looked up, give none (openai's effort, Qwen's thinking). Exception: anthropic's thinking defaults to `summarized` (the provider returns no thinking text by default; the platform chooses a summary).
- Not every model has every knob: anthropic has no `temperature`; openai declares `thinking` only when `reasoningSummary != "off"`. Never declare or send unsupported parameters.
- SDK pure functions: `assertValidDeclarations(plugin, decls)` (self-tests and the kernel at load), `validateParams`, `sanitizeParams`. The conformance suite has a `declares valid parameters` case.
- Parameter decisions are logged with each model call, so requests can be reconstructed.

`model-provider@2` is the only major: `@1` (`capabilities.effort` + `req.effort`) was removed before 0.1.0, and the kernel refuses to load an extension that provides another major. Effort is the standard `effort` knob a model declares in `parameters`.

## Dialect presets (OpenAI-compatible APIs)

`plugins/openai-compatible` uses the official `openai` SDK's `chat.completions` against Chat Completions-compatible services. Their differences (thinking fields, usage fields, replay rules) live in dialects in `src/dialects.ts`: pure data plus stateless mapping functions (`parameters(model)`, `applyParams`, `readDelta`, `replayAssistant`, `usage`).

- Verify every field against the provider's official docs and note the source and verification date in a comment; don't implement fields you can't find.
- A dialect looks only at the message itself and request-level settings (model and its deployment attributes, whether tools are present, the parameters), never at other messages (append-only, below).
- To add a dialect: add a `Dialect` in `dialects.ts`, register it in `DIALECTS` and the config's `dialect` enum, and add fixtures and error mapping cases.
- The external model id is `<endpoint name>/<model id>`; keys go in the top-level `apiKeys` (endpoint name -> key): `secret()` works only on object field paths, and a key inside an `endpoints[]` element makes the extension fail to load.
