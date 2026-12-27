# Writing extension UI: Tier 1 ctx.ui and UiView blocks

Part of [SKILL.md](../SKILL.md).

## Tier 1: `ctx.ui`

```ts
setup(ctx) {
  ctx.ui.view("tasks-panel", async ({ orgId, accountId, conversationId, locale, signal }) =>
    tasksView(conversationId === undefined ? [] : await readTodos(ctx.db, conversationId)),
  );
  ctx.ui.action("tasks-panel", async ({ actionId, payload, answer, signal }) => {
    // ...
    return { toast: { zh: "已清空", en: "Cleared" } }; // or { view: newView }, or {}
  });
}
// when the data changes:
await ctx.ui.invalidate({ orgId, conversationId, contribution: "tasks-panel" }).catch(() => {});
```

- `view` / `action` can be called only in `setup`, with an id in `permissions.ui.views`, otherwise `ExtensionPermissionError`; registering the same id twice throws.
- The identities in the arguments (`orgId`, `accountId`, `role`, `conversationId`) are set by the kernel after authentication: a conversation view has already verified that the caller can access the conversation, and the extension never gets the user's session. Org pages get no `conversationId`. `locale` is the web app's language (`zh` / `en`, default `en`); produce the view's text in it.
- **5 second timeout; both `render` and `action` must respond to `signal`**: pass it to queries and external requests (`fetch(url, { signal })`) and give up as soon as it aborts. After a timeout the user sees a failure and may retry, so a write in an `action` must not keep running to completion.
- A failure affects only that block (error and "Retry"); nothing is written to the conversation log. Error codes:

  | Code | Status | When |
  |---|---|---|
  | `ui.not_found` | 404 | extension not enabled / not loaded, contribution missing, an embed fetched as a view, the view has no action, the conversation is not accessible |
  | `ui.render_failed` | 502 | `render` threw (your message is not echoed) |
  | `ui.action_failed` | 502 | `action` threw |
  | `ui.invalid_view` | 502 | the returned view or toast is invalid |
  | `ui.timeout` | 504 | over 5 seconds (`signal` aborted) |
  | `validation_failed` | 400 | a conversation view lacks `conversationId`, an org page carries one, the action body is over the limit |

- Action request body: `actionId` 1-200 characters; `payload` <= `UI_LIMITS.payloadBytes` UTF-8 bytes of JSON; form `answer` keys and multi-select length <= `UI_LIMITS.tableRows`, a single text <= `UI_LIMITS.textChars`. Returning `{ view }` replaces the view (badge included); `{ toast }` shows `toast[locale]`.
- **`invalidate({ orgId, conversationId?, contribution })`**: `contribution` is any id in the manifest `ui` (view or embed), `conversationId` a conversation UUID. With a conversation, the conversation's event stream gets it; without, the org-level UI stream. It crosses replicas for you. A target where the extension is not enabled in `orgId` or the conversation is not in `orgId` is silently dropped. It is only a "fetch again" hint (authorization happens on fetch), so a refresh failure must not affect business writes: `.catch(() => {})`.
- **The web app coalesces refreshes** (one request in flight per view, one re-fetch after it however many arrive, the old view kept meanwhile, everything re-fetched after a reconnect), so call `invalidate` on every write without throttling.

## Tier 1: `UiView` blocks and limits

The types and `validateUiView` are in the SDK (`ui.ts`); the kernel validates every `render` / `action` return, and an invalid one is `ui.invalid_view`.

| Block | Fields | How the web app draws it |
|---|---|---|
| `heading` | `text` (non-empty) | small heading |
| `text` | `markdown` | **Shown as plain text with line breaks** for now: Markdown is not rendered, links are not clickable, raw HTML is text. Validation still requires links to be absolute http(s) addresses |
| `checklist` | `items[{ text, status: pending / in_progress / completed }]` | a checklist; `in_progress` highlighted, `completed` struck through |
| `keyValue` | `items[{ label, value }]` | key-value table |
| `table` | `columns[{ key, label }]`, `rows[Record<key, string>]` | data table. Column keys cannot repeat; a row cannot have undeclared columns, but may omit columns |
| `code` | `language?`, `text` | monospace code block |
| `image` | `url`, `alt` | **Absolute http(s) addresses only** (<= 2000 characters); a relative address under the extension's routes is rejected |
| `chart` | `kind: bar / line`, `series[{ label, value }]` | bar / line chart; `value` is a finite number |
| `actions` | `buttons[{ actionId, label, payload?, danger? }]` (non-empty) | a group of buttons, calling back into `ctx.ui.action` |
| `form` | `form: InputForm`, `actionId`, `submitLabel` | the form fields of `AskUserQuestion`; submitting goes through `action` (with `answer`); not submitted while a required field is empty |

A view may carry a `badge` (<= 32 characters), such as todo's "2/4".

- **Limits `UI_LIMITS`**: `blocks` 50; `tableRows` 200 (also the cap on keyValue items, table columns, chart points and buttons); `checklistItems` 100; `textChars` 20000 (all text in the view; a form counts by JSON length); `payloadBytes` 2000 (one button `payload` as JSON; unserializable is an error). Going over invalidates the whole view, so truncate yourself and add text such as "N more items".
- **`actionId` is unique across the whole view** (buttons and forms together).
- **Danger buttons** `danger: true`: the web app asks the user to type the button text before running. Mark every delete, clear and irreversible operation. View buttons are never primary buttons.
- **Use `Object.hasOwn(row, key)` for table cells**, not `row[key]` or `key in row`: a column key may be `constructor` or `toString`.
- Text in a view is for people (by `locale`) and never enters the model context.
