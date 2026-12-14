# @capybara-hq/plugin-example-counter

## 0.1.0-rc.10

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.9

### Patch Changes

- 47913ca: Drop `permissions.outbox`. It was a stopgap for the isolated tier, where `ctx.queue.add` needed the
  `outbox` permission; since kernel 0.1.0-rc.174 the queue carries its own outbox, so `queue` alone
  is enough.

## 0.1.0-rc.8

### Minor Changes

- 1371b5c: The counter is per organization. `POST /inc`, `GET /count` and `POST /inc-later` are `member`
  routes now (a member of the org with a personal API token, at
  `/plugins/example-counter/orgs/:orgId/...`) instead of `public` ones, and each org has its own
  count. Migration `0002_org_scope` adds `org_id` to `counters` and `events` under row-level security
  and drops the old deployment-wide count, which belonged to no org. The delayed job carries its org,
  and the `counter@1` report returns the requested org's count. The step comes from each call's
  effective config (`caller.config`) and travels in the delayed job's data, not from the setup context,
  which does not hold the deployment config on the isolated tier. On the isolated tier `ctx.db` exists
  only in an org's lane, so the public routes, which ran without an org, failed there.
  It also declares `permissions.outbox`: on the isolated tier `ctx.queue.add` becomes a durable
  outbox effect, which the grant serves only when the manifest declares it.

### Patch Changes

- 1371b5c: The deployment config's `step` is `.int().min(1)` instead of `.int().positive()` (same values
  accepted): `positive()` becomes `exclusiveMinimum`, outside the isolated tier's config subset, which
  forced the plugin into full access (`execution.config.unsupported`). It now runs isolated in the
  isolated plugins workflow (its migrations, public routes, queued job and `counter@1` report).

## 0.1.0-rc.7

### Patch Changes

- cb930d3: Bind HTTP routes with `ctx.http.registerRouter` (core plan task 3.2a), which replaces
  `ctx.http.route`; these four now need `@capybara-hq/plugin-sdk` 0.1.0-rc.117 (kernel
  0.1.0-rc.169). example-board declares its live updates (`GET /ui/events`) as
  `response: "stream"`, since the kernel now reads unary responses whole. example-board and browser
  declare `surfaces` on every `embed` route (core plan task 3.2c): a board route accepts embed
  tickets of `board` and `board-conv` only, a browser route those of the `browser` panel only.

## 0.1.0-rc.6

### Patch Changes

- 2a488b1: `counter@1` now offers only the SDK's `readUsageCounters` (the current count in the admin
  overview's usage counters) instead of the custom `get()` method. An isolated counter may offer only
  the SDK's methods, and a cross-extension custom method is not part of the contract.

## 0.1.0-rc.5

### Patch Changes

- 99bf4e7: Declare the model metadata caches, delayed jobs, and transactional outbox effects used by these
  extensions, with English and Chinese purposes for permission review.

## 0.1.0-rc.4

### Patch Changes

- fd77b82: The deployment config is marked platform-only (unified plugin config, core#720): this plugin has no
  org-bound entry, so an org never overrides its fields.

## 0.1.0-rc.3

### Patch Changes

- 8aea061: Declare route access (plugin-sdk 0.1.0-rc.23): `/inc`, `/count` and `/inc-later` are `public`, a
  deployment-wide demo (the kernel rate-limits the public writes per client IP).

## 0.1.0-rc.2

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.1

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): a line counter icon.
