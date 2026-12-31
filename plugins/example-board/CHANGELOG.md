# @capybara-hq/plugin-example-board

## 0.1.0-rc.8

### Patch Changes

- 576cc0a: Let the board iframe shrink when cards disappear and keep keyboard focus visible as the board or window resizes.

## 0.1.0-rc.7

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.6

### Patch Changes

- cb930d3: Bind HTTP routes with `ctx.http.registerRouter` (core plan task 3.2a), which replaces
  `ctx.http.route`; these four now need `@capybara-hq/plugin-sdk` 0.1.0-rc.117 (kernel
  0.1.0-rc.169). example-board declares its live updates (`GET /ui/events`) as
  `response: "stream"`, since the kernel now reads unary responses whole. example-board and browser
  declare `surfaces` on every `embed` route (core plan task 3.2c): a board route accepts embed
  tickets of `board` and `board-conv` only, a browser route those of the `browser` panel only.

## 0.1.0-rc.5

### Patch Changes

- 5bb8718: Explain the example board's routes, embeds, and update events in Chinese and English.

## 0.1.0-rc.4

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.3

### Patch Changes

- 8aea061: Declare route access (plugin-sdk 0.1.0-rc.23): the page and its script are `public`, the data
  routes (`/ui/cards`, `/ui/cards/:id`, `/ui/events`) are `embed`. The kernel verifies the embed token
  (Bearer or `?token=`) before the handler, which reads org, conversation and expiry from `caller`
  instead of calling `ctx.ui.verifyEmbedToken`; a platform-scope token gets 403.

## 0.1.0-rc.2

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.1

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): a line board icon.
