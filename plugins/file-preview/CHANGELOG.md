# @capybara-hq/plugin-file-preview

## 0.1.0-rc.12

### Patch Changes

- 5b88442: Give code, spreadsheet, archive and PDF actions larger touch targets and keep PDF controls reachable in narrow panes.

## 0.1.0-rc.11

### Patch Changes

- 9e3151c: Allow keyboard users to tab to and scroll overflowing code, spreadsheet and Word previews. Content that fits stays out of the tab order.
- bd880ab: Stack archive navigation above the preview in narrow panes, scroll wide Word tables independently and keep the code wrap control visible during horizontal scrolling.

## 0.1.0-rc.10

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.9

### Patch Changes

- cb930d3: Bind HTTP routes with `ctx.http.registerRouter` (core plan task 3.2a), which replaces
  `ctx.http.route`; these four now need `@capybara-hq/plugin-sdk` 0.1.0-rc.117 (kernel
  0.1.0-rc.169). example-board declares its live updates (`GET /ui/events`) as
  `response: "stream"`, since the kernel now reads unary responses whole. example-board and browser
  declare `surfaces` on every `embed` route (core plan task 3.2c): a board route accepts embed
  tickets of `board` and `board-conv` only, a browser route those of the `browser` panel only.

## 0.1.0-rc.8

### Patch Changes

- c674235: Add inline bilingual permission purposes to the `file-preview` extension manifest (`provides`,
  public static `/ui/*` routes, and `ui.embeds`).

## 0.1.0-rc.7

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.6

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.5

### Patch Changes

- a7a93b4: The browser panel and the file previewer paint no ground of their own before the host's `init`:
  it was the light `Canvas` colour whatever the host's theme, so the embed flashed white in the
  dark theme before its tokens arrived. Transparent, the host's pane shows through until then.

## 0.1.0-rc.4

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.3

### Patch Changes

- 5aa3c09: Drop the `html` previewer: the kernel's built-in previewer renders HTML (full rendering, CDN
  allowlist) since capybara 0.1.0-rc.52 (kernel 0.1.0-rc.46).

## 0.1.0-rc.2

### Patch Changes

- c709672: The preview shell draws scrollbars as the host theme's thumb (`--cb-scroll-thumb`) on a transparent
  track, as the host does, so a dark theme no longer shows a light scrollbar track.

## 0.1.0-rc.1

### Patch Changes

- c0c15ff: THIRD-PARTY-LICENSES.txt now covers the whole production dependency closure of the prebuilt
  bundles (exceljs, JSZip), not only their direct dependencies.
