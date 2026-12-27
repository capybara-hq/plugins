---
name: writing-extensions
description: 'Use when creating or changing an extension under plugins/*: defineExtension manifest, permissions and approval, trust model, orgScoped extension points, deployment and org-overridable config with secret(), ctx APIs, multi-replica rules, no-restart lifecycle, hooks, packing with capybara-plugin, npm provenance, and dual-replica tests.'
---

# Writing extensions

Terms: an **extension** is the in-process code (`defineExtension`, `ctx`, the permission manifest, approval); it **provides** or **consumes** **extension points** (versioned contracts such as `channel@1`). A **plugin** is the install and distribution unit (a bundle that may hold one extension, connector templates and skills; see `.agents/skills/writing-plugins`). Each package under `plugins/*` (`@capybara-hq/plugin-<name>`) holds one extension of the same name, so the extension's name is its plugin's name.

This skill is the author half. The kernel half (the extension host, reconcile, permission review and approval, name ownership, bootstrap plugins, the hook dispatcher) lives in core: [writing-extensions in core](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-extensions). Core packages (`@capybara-hq/plugin-sdk`, `@capybara-hq/testing`, `@capybara-hq/plugin-tools`, `@capybara-hq/plugin-model-fake`) come from npm. A contract change (SDK, kernel) needs a PR in `capybara-hq/core` first.

Reference implementation: `plugins/example-counter` (db transaction + idempotent queue job + provide; copy it to get started). See also `.agents/skills/writing-model-providers`, `.agents/skills/writing-tools` (`ctx.tools`, reference `plugins/todo`), `.agents/skills/writing-connectors`, `.agents/skills/writing-channels` (`plugins/slack`, `plugins/lark`), `.agents/skills/writing-extension-ui` (`plugins/todo`, `plugins/example-board`), `.agents/skills/writing-device-providers`, `.agents/skills/writing-object-store-providers`.

## Hard constraints (read this first)

| Rule | Rule id (`pnpm check` = `capybara-plugin check`) |
|---|---|
| May only import `@capybara-hq/plugin-sdk`, `zod` and other third-party npm packages; **may not** import `@capybara-hq/kernel` or files outside the plugin directory. Tests may use the devDependencies `@capybara-hq/testing` and `@capybara-hq/plugin-model-fake` | `plugin-imports-kernel`, `plugin-imports-outside` |
| Must not use `setTimeout` / `setInterval` / `setImmediate` / `node:timers` | `plugin-timer` |
| No top-level `let` / `var` / `new Map/Set/WeakMap/WeakSet` / array literals at module level | `plugin-module-state` |
| `ctx.secrets` / `ctx.storage` / `ctx.models` / `ctx.http.route` / `ctx.tools.register` / `ctx.extensionPoints` / `ctx.ui.view` / `ctx.ui.action` / `ctx.hooks.on` / `ctx.setup.check` used in `setup(ctx)` must be declared in the manifest | `perm-secrets`, `perm-storage`, `perm-models`, `perm-http`, `perm-tools`, `perm-extension-point`, `perm-ui`, `perm-hooks`, `perm-setup-check`, `perm-reserved` (access that cannot be confirmed: a destructured ctx, a computed member) |
| `ctx.kv` writes must carry `ttlSeconds` (enforced at the type level) | `pnpm typecheck` |
| Queue names and job ids contain no `:` (a BullMQ limit) | Runtime: `ctx.queue.define` / `add` throw `TypeError` |

### Why timers and module-level state are banned

Production runs multiple replicas, and the writer and the reader may not be in the same process. An in-process Map / timer exists only in the process that created it: other replicas cannot read it or stop it. A single-process dev setup cannot expose this, so avoid it while writing the code.

| What you want | Not this | This |
|---|---|---|
| Share state across requests | A module-level `Map` | Durable data in `ctx.db`; temporary / expiring state in `ctx.kv` (with TTL) |
| Delayed / periodic work | `setTimeout` / `setInterval` | `ctx.queue.add(name, data, { delayMs })` |
| An abortable wait within a single request (backoff, streaming interval, timeout) | A Promise wrapping `setTimeout` | `AbortSignal.timeout(ms)`, listened to together with the caller's `signal` |
| Notify other replicas | In-process events / callback tables | `ctx.bus.publish` / `subscribe` |
| "Whoever opens closes" pairing | The opener holds a handle in memory | The opener expires itself (TTL) + the closer broadcasts |

`AbortSignal.timeout(ms)` is only for waits **within this request** that end when the request ends. Any need of the form "do something after a while / at intervals", however short, goes through `ctx.queue` (`delayMs`), because when the time comes another replica may be the one handling it.

Only truly read-only constants (regex tables, fixed lookup tables) are exempt: write `// capybara:allow-module-state <reason>` at the **end of the same line** as the declaration or on the **line immediately above**; the reason cannot be empty.

## Trust model

- **An extension runs in the kernel process with full trust**, and its migration SQL runs over the kernel's database connection. So only a super admin installs an extension into a deployment; untrusted integrations are built as external apps calling the kernel over HTTP.
- **The permission manifest and approval are governance, not a sandbox**: what the manifest really blocks is the resources the kernel holds (`ctx.secrets`, `ctx.storage`, tools, routes, extension point consumption, UI, hooks); the rest (network domains) is transparency and audit.
- Review looks only at the static manifest and migration SQL and does not execute extension code. Migration statements that write outside the extension's own schema, change permissions / roles, create functions / triggers or control transactions, destructive statements and `DO` blocks are shown to the deployer as sensitive warnings; **a change in those warnings also needs re-approval**.
- **Do not pack untrusted source**: `capybara-plugin pack` bundles with esbuild and then `import`s the bundled entry to generate the static manifest, so the module's top-level code runs on your machine.

## References

| Reference | When to open |
|---|---|
| [references/manifest-and-lifecycle.md](references/manifest-and-lifecycle.md) | `defineExtension` fields, `permissions` table, `requires`/`optional`/`orgScoped`, static `perm-*` check, approval rules, `setup` timeout, revocation and no-restart reload, SDK range |
| [references/config.md](references/config.md) | Deployment config, org-overridable fields vs `platformOnly`, `hot` fields, per-call config, `configUrlFetch`, `secret()` path rules |
| [references/ctx-and-hooks.md](references/ctx-and-hooks.md) | `ctx.*` reference table, brokered vs pass-through providers, `ctx.http.route` auth and limits, `ctx.setup.check`, `ctx.hooks` (observe vs policy), durable counters and idempotent jobs |
| [references/testing-and-packaging.md](references/testing-and-packaging.md) | `createDualReplicaHarness`, real-kernel tests, shared test containers, `capybara-plugin pack` / esbuild bundling, npm provenance, no-restart upgrade/migration lifecycle |

## New extension checklist

1. Copy `plugins/example-counter`; change the package name `@capybara-hq/plugin-<name>`, `name` (in the manifest and in `.capybara-plugin/plugin.json`) and the PG tables.
2. Add the plugin to the root `tsconfig.json` `references` if the repository lists plugins there.
3. Write migrations per `.agents/skills/writing-migrations`.
4. `pnpm lint && pnpm typecheck && pnpm check && pnpm exec vitest run plugins/<name>` (or `pnpm verify`).
5. Changes that affect a release get a changeset (`pnpm changeset`).
