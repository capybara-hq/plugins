# Writing extensions: Manifest, permissions and lifecycle

Part of [SKILL.md](../SKILL.md).

## Manifest (defineExtension)

```ts
import { defineExtension } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

export default defineExtension({
  name: "my-plugin",          // ^[a-z][a-z0-9-]{1,40}$, the name kernel is reserved; the PG schema is plugin_my_plugin
  version: "0.1.0",           // semver, equal to package.json and plugin.json
  sdk: "^0.1.0-rc.0",         // compatible SDK version range (a plain ^0.1.0 refuses rc kernels)
  provides: ["counter@1"],    // extension points provided, of the form name@major, must be registered in the SDK
  requires: [],               // extension points of other extensions depended on (optional; cannot duplicate provides)
  optional: [],               // optional dependencies: loads even when the provider is missing, list is empty on use
  permissions: {              // permission manifest: what is not declared is forbidden, see below
    http: [{ method: "POST", path: "/inc", access: "public" }],
  },
  config: {
    deployment: z.object({ step: z.number().int().positive().default(1) }), // the only config level
    // there is no org level: deployment fields are org-overridable unless platformOnly(...)
  },
  migrations: "../migrations", // relative to the entry file's directory; under both src/ and dist/ it points to the plugin root migrations/
  setup(ctx) { /* see below */ },
  // dispose(ctx) { /* optional: close resources you built outside ctx */ },
});
```

`defineExtension` validates the manifest at load time and throws if it is invalid.

**Permission manifest (`permissions`)**: the kernel builds `ctx` from the manifest; access to a platform API that is not declared throws `ExtensionPermissionError` (the message names the manifest item) and is audited. **No capability is granted implicitly** (capybara-hq/core#1519):

- `kv`, `lock`, `bus`, `queue` and `outbox` must each be declared. Write a flag (`kv: true`) or a flag with its purpose (`kv: { purpose: { zh, en } }`). Each becomes the grant key `permissions.<name>`, which the platform can revoke. On both tiers an undeclared or revoked use throws `ExtensionPermissionError` ("declare "kv" in the permissions of the extension manifest …") and is audited. Isolated code sees only a failed broker call; the kernel records the reason. `capybara-plugin check` reports an undeclared `ctx.kv` / `ctx.lock` / `ctx.bus` / `ctx.queue` / `ctx.outbox` statically.
- `provide` is governed by the manifest's `provides`: providing an undeclared point throws.
- `ctx.db` is confined to your own `plugin_<name>` schema, with tables only from your reviewed migrations.
- `ctx.config` is the validated deployment config, whose fields are recorded in the approval.
- `ctx.log` is always present.
- `ctx.net` is always present: `network` below is display only, and a private endpoint alias needs its `net.privateEndpoints` declaration and a grant.

| Item | Form | Description |
|---|---|---|
| `secrets` | `secrets: true` | Required to use `ctx.secrets` |
| `http` | `[{ method, path, access }]` | Every `ctx.http.route` must be listed; `method` GET / POST / PUT / DELETE, `path` starts with `/`; `access` is required: `public` (anyone), `embed` (an embed token of this extension), `member` or `admin` (an org member / admin with a personal API token). The kernel enforces it before the handler runs (see "Extension routes"); `public` and `embed` are highlighted as sensitive at review |
| `tools` | `["write"]` | The local name of each `ctx.tools.register` tool (without the `<extension name>__` prefix); tools see conversation content and are highlighted |
| `network` | `["api.example.com"]` | Fixed domains accessed; display only, not enforced; omit when endpoints come from config; no wildcards |
| `ui` | `{ views: ["tasks"], embeds: ["board"] }` | One-to-one with the manifest's top-level `ui`: views do not block loading, embeds need approval and are sensitive. See `.agents/skills/writing-extension-ui` |
| `storage` | `storage: true` | Required to use `ctx.storage`; without an `object-store@1` provider in the deployment the extension does not load (pending, dependency). See "When to use each ctx item" |
| `hooks` | `["model.request", "usage.report"]` | Mount points of `ctx.hooks.on`; sensitive at review. See "Hooks" |
| `policyHooks` | `["model.request"]` | Mount points with `mode: "policy"` hooks: only `model.request` / `tool.preExecute`, each also listed in `hooks` |
| `models` | `[{ purpose: "<extension name>.<name>", kind: "embedding", label: { zh, en } }]` | Model purposes the extension calls `ctx.models` with. Org admins map each purpose to an enabled model of its kind (the super admin sets the deployment default); `ctx.models.embed({ orgId, purpose, input, inputType? })` and `describe({ orgId, purpose })` accept only declared `embedding` purposes, only for an org where the extension is enabled. `embed` throws `model.unconfigured` when the org has no model for the purpose (`describe` returns null), so a feature built on it needs a path without embeddings. Using `ctx.models` without a non-empty `models` reports `perm-models`; each `embed` fires `model.request` (`purpose: "embedding"`) and is reported through `usage.report`. Reference: `plugins/memory` (`memory.embed`) |

**Extension point consumption (`requires` / `optional`)**: `ctx.extensionPoints.get / list(ref)` only takes refs declared in `requires` / `optional` (or the extension's own `provides`); any other ref reports `perm-extension-point`. Only pass-through extension points (`channel`, `directory`, `identity-source` and so on) can be taken; brokered ones (model providers, connectors, sandboxes, secret stores, object stores) are used only through platform APIs, and taking one directly throws. If a `requires` provider is missing, this extension does not load; if an `optional` is missing it loads, `list` is empty and `get` throws `ExtensionPointUnavailableError`. For a multi-select extension point, `get` takes the provider name.

**`orgScoped` extension points**: for an extension point registered as `orgScoped` (`channel`, `directory`; see the registry in the SDK's `extension-point.ts`), availability depends on whether the org enabled the provider. `identity-source` is not org-scoped (login is deployment-level: the super admin turns it on in the extension page's 登录 (Sign-in) section, or with the `login-sources.update` operation). An org can only enable your extension when every `orgScoped` extension point it `requires` has an enabled provider in that org. Without `orgId` the call is the deployment-level view (synchronous, unfiltered); with `{ orgId }` it is async and filtered by that org's enablement (queried each time):

```ts
// Deployment level (in setup): synchronous
const providers = ctx.extensionPoints.list<Directory>("directory@1");
// One org's view (at the call site): async; rejects with ExtensionPointUnavailableError when that org has not enabled the provider
const dir = await ctx.extensionPoints.get<Directory>("directory@1", "lark", { orgId });
const enabled = await ctx.extensionPoints.list<Directory>("directory@1", { orgId });
```

**Call context principle**: `setup(ctx)` receives the **deployment-level** context, which cannot see any org, account or conversation. The kernel passes the context of each call in the call parameters, decided by the extension point: tool execution carries org, account, agent and conversation (`ToolCallContext`); a channel carries the `connectionId` and that connection's config; a directory carries that org's config; login carries the deployment config and the authentication request; a queue job has only what you put in its data (usually `orgId`; the kernel checks the extension is enabled in that org). So **never keep org / conversation / identity in module variables or the ctx closure between calls**; take them from the call parameters, and keep cross-call data in your own `ctx.db`.

**Static check (`perm-*` of `pnpm check`)**: scans the `ctx` parameter of `setup` (including local aliases and a ctx passed by position to functions **in the same file**) and compares `ctx.secrets`, `ctx.http.route(method, path)`, `ctx.tools.register({ name })`, `ctx.extensionPoints.get|list(ref)`, `ctx.ui.view|action(id)`, `ctx.setup.check(id)`, `ctx.hooks.on(mount)`, `ctx.storage` and `ctx.models` (needs a non-empty `permissions.models`; the purposes are checked at run time) with the manifest. Route paths, tool names, refs, UI ids, setup check ids and hook mounts must be string literals (or a const in the same file); a dynamic value reports "cannot statically confirm"; for one truly known only at runtime (and reviewed), write `// capybara:allow-dynamic-permission <reason>` at the end of that line or on the line above (reason required; it only waives "cannot statically confirm"). The check cannot follow ctx into another file (the runtime `ExtensionPermissionError` is the backstop), so keep the code that uses platform APIs in the same file as `setup`.

**Approval as an author sees it**: the deployment records an approved permission snapshot (the items above, provides / requires / optional, config fields, the tables created by migrations, the migration warnings digest). A new extension, or an upgrade with **any item beyond the snapshot**, does not load until a super admin approves (extensions that `requires` it wait too); a shrunk or equal set loads directly. Per-entry comparison: changing a route's `access` (the key is `permissions.http.<access>:<METHOD> <path>`) or a config field from secret to ordinary is a new entry too. So **every extra item you add in a release makes the deployer stop and approve**; do not declare extra items casually. An unapproved extension's migrations do not run. Development and tests use the kernel config `extensionPermissions.autoApprove: true` (the dual-replica harness sets it); never in production. Extensions that provide `device-provider@2`, `object-store@1`, `channel@1`, `directory@1` or `identity-source@1` are shown as sensitive at review.

**`setup` must return**: setup runs serially in dependency order and is time-limited for installed extensions (`extensionHost.reloadSetupTimeoutSeconds`, default 60 s; a timeout is `setup_failed` and retried on the next reconcile); migrations are limited by `extensionHost.migrationTimeoutSeconds` (default 300 s). Extensions declared in the startup config are not time-limited, so a setup that never resolves hangs the kernel start. When you need to wait for an external dependency, set your own timeout in setup and throw, or move the wait into a queue job.

**Revocation and reloading (no restart)**: an instance can be revoked while the process runs (disabled, uninstalled, replaced on upgrade, or a provider it `requires` / `optional`s got a new instance). The kernel keeps a ledger per instance: every registration made through ctx (tools, routes, queue workers, bus subscriptions, `ctx.lock` leases, UI views / actions, hooks, `provide`) is revoked for you, so **the extension does not unsubscribe or release anything itself**. Order: stop accepting new calls -> wait for in-flight tool calls, provider calls and queue jobs (at most `extensionHost.drainSeconds`, default 30 s; unfinished tool calls become an English error result for the model, unfinished queue jobs **run again** on the new instance, so handlers must be idempotent) -> abort `ctx.signal` -> revoke the ledger -> call the optional `dispose(ctx)` (at most `extensionHost.disposeTimeoutSeconds`, default 10 s). So:

- Long-running work you start yourself (polling, long connections) listens to `ctx.signal` and wraps up; clients or pools you `new` yourself are closed in `dispose`; never register through ctx inside `dispose`. When setup throws, `dispose` is not called.
- Provider calls the kernel makes (connector sessions, sandbox calls, every model call and stream) count as in flight too and are aborted at the drain limit through the `AbortSignal` in their parameters: honor it.
- After revocation the `req.signal` of in-progress requests on your routes aborts and `/plugins/<name>/*` returns 503 `extension.unavailable`.
- The old module stays in memory until the process restarts, so **module-level state is not reset**, yet another reason it is banned.
- **Dependents are reloaded** when a provider's instance is replaced, and unloaded when a required provider is gone. So **do not cache another extension's extension point implementation in setup**; look it up at the call site.

The `sdk` range is validated by the kernel against the SDK package version. A plain `^0.1.0` does not accept `0.1.0-rc.N`, so ranges are written `^0.1.0-rc.0` while the SDK is an rc. In 0.x a caret only matches the same minor: **when the SDK bumps minor (such as 0.2.0), every extension's `sdk` range must change in sync**, or the kernel refuses to load it.
