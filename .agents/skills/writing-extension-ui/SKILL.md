---
name: writing-extension-ui
description: 'Use when adding UI to an extension (conversation panels, properties sections, inline tool-result cards, org pages, or file previewers): choosing Tier 1 UiView vs Tier 2 embed iframes, slots and icons, manifest and perm-ui checks, ctx.ui view/action/invalidate, UiView blocks and limits, ToolResult.display, embed tokens, proxy/bridge, and tests.'
---

# Writing extension UI

This skill covers only the UI an extension contributes; for general extension authoring (manifest, approval, ctx, multi-replica rules, dual-replica tests) see `.agents/skills/writing-extensions`, for tools `.agents/skills/writing-tools`. The web host (the conversation page slots, the "Extensions" menu, the `/plugin-ui` proxy, the bridge's host side), embed token issuing and view rendering are core's: [writing-extension-ui in core](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-extension-ui).

A theme (design tokens, fonts, logo, app icons, avatar presets, the sign-in decoration) is plain plugin files and needs no extension: `themes` in `.agents/skills/writing-plugins`.

Reference implementations:

- Tier 1 (rendered schema view): `plugins/todo`, views `tasks-panel` / `tasks-section` / `tasks-card`; `plugin__todo__write` returns `card` and calls `invalidate` after writing.
- Tier 2 (embed): `plugins/example-board`, org page `board` and conversation panel `board-conv` (`slot: "org.page"` and `slot: "conversation.panel"`), icon `layout-grid`, with live SSE refresh.

## How to choose between the two tiers

| | Tier 1: rendered schema (`kind: "view"`) | Tier 2: embed (`kind: "embed"`) |
|---|---|---|
| What the extension provides | `render()` returns a `UiView` (a list of blocks), drawn by the web app with design system components | A full page of HTML / JS served by extension routes, placed in a sandboxed iframe |
| Styles and code | The extension cannot write styles or run code | The page is responsible for itself and can use the `--cb-*` design tokens sent by the outer page |
| Interaction | Buttons and forms call back into `ctx.ui.action` | Anything (drag and drop, multi-user collaboration, complex forms) |
| Refresh | `ctx.ui.invalidate` -> the web app re-fetches the view | The extension opens its own SSE / long polling |
| Approval | Recorded in the snapshot, **does not block loading** | **Blocks loading**, needs approval, a sensitive item |

**Use tier 1 whenever you can**: lists, progress, key-values, tables, simple charts, a few buttons or one form are all covered, and there is no new security surface. Only what blocks cannot draw (kanban drag and drop, real-time multi-user editing, workflow canvases) should be an embed.

A contribution appears only in **orgs where this extension is enabled**; kind view also requires that the extension registered a render with `ctx.ui.view`.

**Roles**: `slot: "org.page"` contributions (view and embed) are given only to org roles **member and above**; for a guest every org page route answers 404 `ui.not_found`. Conversation slots (`conversation.panel`, `conversation.properties.section`, `conversation.tool-result.card`) follow the conversation rule (anyone who can read the conversation, guests included). The extension reads `role` (`owner` / `admin` / `member` / `guest`) in `UiRenderArgs` / `UiActionArgs` / `EmbedClaims` and may tighten further (e.g. only member and above change data); it does not need to block guests from org pages itself.

## Slots

A contribution names the `slot` it goes in (`"<id>"`, or `"<id>@<n>"` for a version; version 1 when omitted); `slot` is required. The old `place` key is gone from the SDK, and so is `aliasOf`.

| Slot | Where | Notes |
|---|---|---|
| `conversation.panel` | A right panel opened from the extension's icon in the conversation title bar | Full height, one at a time |
| `conversation.properties.section` | A section of the conversation's properties panel | Rendered `dense`; a `badge` shows as the section's value (todo's "1 / 3"); a view with nothing to show (no blocks, or only empty lists) is not drawn at all, so return `{ blocks: [] }` to hide the section (todo before the first write). `after` names one of the slot's anchors to sit after (default: the first) |
| `conversation.tool-result.card` | An inline card in the stream | **Hangs off a tool result**: the tool returns `card: { view: "<card view id>", key? }` in its `ToolResult` (display only, never in the model's context). A card naming no contribution of this slot from the same extension is dropped with a warning and the result still succeeds. Extensions cannot write card events into the log themselves |
| `org.page` | An org page under "Extensions", route `/p/<plugin>/<id>` | Member and above |
| `file.preview` | An embed previewer of `file-preview@1` (below) | Embed only |

The full catalog (`UI_SLOTS`, with each slot's accepted kinds, scope and anchors) is in the SDK; an unknown slot or version drops the contribution without failing the extension, and `capybara-plugin check` reports it as `ui-slot-unknown`.

- **Icon**: `icon` from `UI_ICONS` (`list-checks`, `layout-grid`, `file`, `chart`, `calendar`, `users`, `bot`, `book`, `message-square`, `puzzle`); default `puzzle`. The title-bar button uses it, so pick one per panel.
- **Open targets**: `UiOpen = { contribution, item? }`, where `contribution` is a `conversation.panel` of the same extension. A view may carry `open` (shown in an inline card's title row and a section header); checklist and keyValue items may carry `open` and `id`; a table block carries a parallel `open?: (UiOpen | null)[]` (never an `_open` key in a row). Clicking opens that panel scrolled to the block or item whose `id` equals `item`; `render` receives it as `UiRenderArgs.item`, and an inline card's render receives `card: { callId, key? }` (served only for a card a tool result of that conversation really recorded).
- **Failures stay local**: a failing block shows "Failed to load · Retry" in that block only (10 s timeout on the conversation page); the stream keeps going.

### File previewers (`file-preview@1`)

Previewing a file output in the right panel is the extension point `file-preview@1` (org scoped, several providers). A provider lists `previewers`, each with an `id` (`[a-z0-9-]{1,40}`), a bilingual `title`, `accepts: { mimeTypes?, extensions? }` (at least one; `image/*` allowed; extensions match case-insensitively), `maxBytes` (≤ `FILE_PREVIEW_MAX_BYTES`, 20 MB) and exactly one of `render(args) => UiView` or `embed: <id of a ui contribution { kind: "embed", slot: "file.preview" }>`.

- The extension never gets a storage key or a URL: `render` reads the bytes through `args.read()`, a read grant for that one file in that conversation, valid only during the call; an embed gets them through the message bridge (`type: "file"` after `init`; `createEmbedBridge({ file })`), and its token claims carry `fileId`.
- An org admin orders and disables previewers; an accepting extension previewer wins over the built-in ones (image, text, Markdown, CSV / TSV), and the person can switch in the panel header. A slow (10 s) or failing previewer affects only the panel and falls back to the file card with Download.
- **An embed previewer's runtime limits** (the same as every embed's): workers start only from `blob:` URLs (`worker-src blob:`). It cannot fetch its own assets: WebKit refuses `connect-src 'self'` in the opaque-origin sandbox, so load scripts and workers through `import()` (and create a worker from a `blob:` URL built from the loaded code), never `fetch`. The reference user is `plugins/file-preview` (seven previewers, workers, sanitizer, limits).
- **Validated at `ctx.provide`**: an invalid provider (`validateFilePreviewProvider`), or an `embed` naming no `{ kind: "embed", slot: "file.preview" }` contribution of the same extension, fails `setup`.

## Manifest

```ts
defineExtension({
  name: "todo",
  ui: [
    { id: "tasks-panel", title, slot: "conversation.panel", kind: "view", icon: "list-checks" },
    { id: "tasks-section", title, slot: "conversation.properties.section", kind: "view", icon: "list-checks" },
    { id: "tasks-card", title, slot: "conversation.tool-result.card", kind: "view", icon: "list-checks" },
  ],
  permissions: {
    tools: ["write"],
    ui: { views: ["tasks-panel", "tasks-section", "tasks-card"] },
  },
  // ...
});

defineExtension({
  name: "example-board",
  ui: [
    { id: "board", title: { zh: "看板", en: "Board" }, slot: "org.page", kind: "embed", path: "/ui/board" },
    { id: "board-conv", title: { zh: "看板", en: "Board" }, slot: "conversation.panel", kind: "embed", path: "/ui/board-conv" },
  ],
  permissions: {
    http: [
      { method: "GET", path: "/ui/board", access: "public" },      // the page: no data, loaded before the token
      { method: "GET", path: "/ui/board-conv", access: "public" },
      { method: "GET", path: "/ui/cards", access: "embed" },       // data: the kernel verifies the embed token
    ],
    ui: { embeds: ["board", "board-conv"] },
  },
});
```

- A contribution `id` matches `^[a-z][a-z0-9-]{0,39}$` and is unique within the extension; both the zh and en parts of `title` are non-empty and <= 100 characters.
- `path` is allowed only on embeds: it starts with `/ui/` and is declared as `GET <path>` with `access: "public"` in `permissions.http`. All routes an embed uses (page, scripts, data, SSE) must be under `/ui/`; the web proxy forwards only there.
- **Two-way cross-check** (`validateUiContributions`, run by `defineExtension` and the kernel): a kind view id must be in `permissions.ui.views`, a kind embed id in `permissions.ui.embeds`, and every id in `permissions.ui` must have a contribution of that kind. An id cannot be on both sides.
- **Approval**: the permission keys are `ui.view:<id>` and `ui.embed:<id>`.
  - `ui.view:*` is recorded and visible at review but **never blocks loading**: an upgrade that adds only views loads as usual and the kernel merges them into the snapshot. Exception: a brand-new extension needs approval even with only views.
  - `ui.embed:*` blocks loading like any new permission and is a **sensitive item** at review.
- **Static check `perm-ui`** (`pnpm check`): the id of `ctx.ui.view(id)` / `ctx.ui.action(id)` must be in `permissions.ui.views` (action is checked against views too). Write the id as a string literal or same-file const; dynamic values and aliasing `ctx.ui` report "cannot statically confirm" (exemption `// capybara:allow-dynamic-permission <reason>` for ids truly known only at runtime; an undeclared id cannot be exempted). When passing `ctx.ui` to another function, pass a wrapper (todo's `{ invalidate: (t) => ctx.ui.invalidate(t) }`) so the check can see the usage.

## The display summary for tool results, `ToolResult.display`

A tool can return a sentence meant only for people, shown on the tool-call row instead of the raw input JSON:

```ts
return {
  content: [{ type: "text", text: renderTodos(todos) }],
  display: { summary: { zh: `更新待办（${n} 项）`, en: `Updated todos (${n} items)` } },
};
```

- Both languages, each <= 200 code points (`validateToolDisplay`); an invalid one is dropped with a warning and the result is written as usual.
- The summary is logged with the result, so reloading restores it; it **never enters the model context**, so anything the model needs goes in `content`. Details in `.agents/skills/writing-tools`.

## References

| Reference | When to open |
|---|---|
| [references/tier1-views.md](references/tier1-views.md) | `ctx.ui.view`/`action`/`invalidate`, 5 s timeout and error codes, `UiView` block schemas, `UI_LIMITS`, danger buttons, and table cell safety |
| [references/tier2-embeds.md](references/tier2-embeds.md) | Embed tokens (`access: "embed"`), `/plugin-ui` proxy header/cache/CSP rules, `capybara-embed/1` postMessage bridge, static vs data routes, and SSE via `ctx.bus` |

## Writing tests

- **Pure functions**: unit-test the view function (todo's `tasksView`) and assert `validateUiView` returns empty; for a tool handler inject a fake `ui` (`{ invalidate: async (t) => void calls.push(t) }`) and assert the arguments; see `plugins/todo/test/todo.test.ts`.
- **Through a real kernel**: `startTestKernel` from `@capybara-hq/testing` serves the view, action and embed-token routes; see `plugins/todo/test/kernel.http.test.ts` and `plugins/example-board/test/board.http.test.ts` (page and conversation tokens, cross-org / cross-conversation isolation).
- **Dual-replica**: `plugins/example-board/test/board-events.dual.test.ts`. For SSE use `openSse(url, headers)` from `@capybara-hq/testing` straight to one replica's port (`replicaOf(res)` confirms where it landed) and wait for frames with `waitFor`. For cross-replica refresh open streams on **both** replicas; for unsubscription assert with Redis `PUBSUB CHANNELS` that no subscription is left.
- Run from the repository root: `pnpm exec vitest run plugins/todo plugins/example-board`.
