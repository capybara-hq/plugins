# Writing channel extensions: channel@1 contract and cards

Part of [SKILL.md](../SKILL.md).

## `channel@1`

```ts
interface Channel {
  connectionSchema: ZodTypeAny;            // use secret() for secret fields
  features: { cards: boolean; edit: boolean; threads: boolean; minEditIntervalMs?: number;
              files?: { maxBytes: number; imageMaxBytes?: number } };
  verify(args): Promise<{ botUserId; botName; tenantId }>;
  connect(args: ChannelConnectArgs): Promise<void>;   // long connection loop
  send(args: ChannelSendArgs): Promise<{ messageId: string }>;
  update(args: ChannelSendArgs & { messageId: string }): Promise<void>;
  sendFile?(args: ChannelSendFileArgs): Promise<{ messageId?: string }>;   // optional file delivery
  webhook?: { handle(args): Promise<ChannelWebhookResult> };   // optional webhook inbound
}
```

### Conventions for inbound events (`InboundEvent`)

- **`messageId` is unique and stable within the connection** (the same when the platform redelivers): the kernel dedupes by it. Slack `<channel>:<ts>`, Lark `message_id`.
- **In a group chat, `target.threadId` = the `messageId` of the thread's root message** (exactly the string sent as `messageId` for the root), not another platform thread id (Lark: the `om_…` of `root_id`, not the `omt_…` of `thread_id`). Not in a thread: omit `threadId` (the kernel uses this message's `messageId` as the thread key and replies into the thread rooted at it). Direct messages carry none.
- **`sender.tenantId`** is the speaker's enterprise (same definition as above). People from another tenant (external contacts, shared channels, other Grid workspaces) can only bind, never act as anonymous guests.
- **`sender.displayName` / `avatarUrl`**: include them if you can (Slack: the event's `user_profile`, else `users.info`; Lark: the user info API), with a short timeout; leave them out rather than miss the platform's ack deadline. The kernel shows the name on the binding page (anti-phishing).
- **`text` has the bot @ stripped**, and `mentionsBot` says whether the bot was mentioned; only tidy the spaces around the @, keep newlines and indentation (code blocks). Mentions of other people become a readable `@name`.
- **Commands are the kernel's** (never parse them): a direct message `/new` starts a new conversation; a text starting with `/name args` (or `/<plugin>:<name>`) that names a skill the person may invoke is posted as a skill invocation, else as text. So keep the leading `/` exactly where the person typed it when stripping the @. Slack treats a message starting with `/` as a slash command and rejects unregistered names, so the Slack app registers `/new`, `/env` and `/capybara <skill> [args]` and the plugin turns each slash command back into that text (`/capybara foo bar` → `/foo bar`; see the Slack README, Commands); invocation also works after a mention (`@bot /fix-issue 12`). Lark passes the text through. Cover this in `plugins/<name>/test/channel.test.ts`.
- **Text only**: attachments are ignored, and a message with only attachments sends no event (for a file share with a caption, only the caption).
- **Edits and recalls send no event**; messages from this bot and other bots are ignored.
- In group chats forward thread replies faithfully (including `mentionsBot: false`); the kernel currently handles only group messages that mention the bot.
- **`card_action`**: `messageId` = the message the card is in; `eventId` = the platform's unique id for this click if available (Slack `<channel>:<card ts>:<clicker>:<action_ts>`, Lark callback `header.event_id`), used for dedupe; in group chats include `target.threadId` if you can.
- **`target.chatType` of a click is only a hint**: the kernel checks the click's chat against the target recorded when the card was sent and uses the **recorded** type, chat and thread, so a tampered callback value or a forwarded card has no effect.
- `directory_changed`: when the platform pushes personnel changes (Slack `team_join` / `user_change`, Lark `contact.user.*_v3`), send `{ type: "directory_changed", tenantId }`; the kernel batches them into a directory sync.

### `connect` and acknowledgement

- `onEvent` is the kernel's: it dedupes (`message` by `messageId`, `card_action` by `eventId`, 24 hours) and durably enqueues, returning quickly. **Resolving means the kernel has reliably received it.**
- **Acknowledge to the platform only after `onEvent` resolves**; on reject **don't acknowledge** (Lark's handler rethrows and the SDK answers 500), so the platform redelivers. Never retry `onEvent` yourself, and do no slow work before it (Slack and Lark ack deadlines are a few seconds).
- Ignored events are acknowledged directly.
- `connect` returns only when `signal` aborts. If it throws or returns early, the kernel records the connection's `last_error`, backs off exponentially (up to 5 minutes) and some replica retries.
- `connect` handles one connection and never decides "whether I should connect": the kernel picks the holder. When the extension is disabled or upgraded, the kernel aborts the old instance's `connect` signal, waits for it to return, and lets the new instance reconnect. So **respond to `signal` promptly and return; never swallow the abort and keep reconnecting**.

### Reconnection

- If the SDK's built-in reconnection swallows errors (Slack SDK 3.1.0 turns a failed `apps.connections.open` into an unhandled rejection; the Lark SDK silently retries on the server's long interval and never returns), **turn it off and write your own loop**: reconnect immediately when the platform recycles a connection normally; on failure or consecutive short-lived connections (under 10 seconds) back off exponentially **with jitter**; after 5 in a row, or when the platform refuses (bad credentials, `link_disabled`, connection limit), **throw**, so the kernel records `last_error` and takes over.
- Wait with an abortable `AbortSignal.timeout` (see `pause` in `plugins/lark/src/wait.ts`), never `setTimeout` (`plugin-timer`).
- When `signal` aborts, close the socket, then return; if it aborts mid-connect, check `signal.aborted` and disconnect (or the connection leaks).

### Webhook inbound (optional, `Channel.webhook`)

Inbound is a **long connection by default**. When the extension implements `Channel.webhook` and the deployment sets `channels.webhookBaseUrl`, an org admin can switch a connection to webhook mode; the platform then calls `POST <channels.webhookBaseUrl>/channels/webhook/<connectionId>` on a gateway replica, and the connection gets no `connect` call.

- **`handle({ connectionId, config, request, signal })`** returns one of (`ChannelWebhookResult`): `respond` (answer directly, no events: the URL-verification challenge), `events` (`InboundEvent`s plus the `ack` response), or `reject` with 400 / 401 / 403 (not genuine; nothing enqueued).
- **Signature verification, decryption, the challenge and timestamp replay checks are the extension's job**; the kernel puts no authentication on the route. `request.body` is the raw bytes (verify over them), `headers` are lower-cased, `receivedAt` is the kernel's receive time. Fail closed: anything not provably genuine is `reject`.
- **The kernel acks only after every event's `onEvent` resolved**; otherwise (or after a 10 s deadline) it answers 503 and the platform redelivers. An empty `events` list just acks.
- **Dedupe uses the same keys as the long connection** (`messageId`, `eventId`): keep them identical in both modes so a redelivery or a mode switch never processes a message twice.
- **Keep it quick**: parse, verify, return; no slow lookups. The kernel caps the body at 1 MiB, answers unknown connections itself, and drops `set-cookie` and framing headers you set.

### `send` / `update`

- `message.text` is Markdown, converted to the platform's native rich text, **not translated**. Over the platform's per-message limit, split into several messages in order and **return the id of the last one** (the kernel edits that one later).
- When `update`'s new text cannot fit one message, throw a non-retryable `ChannelSendError` with `reason: "too_large"`: the kernel then `send`s the full text as a new message. `update` is never called when `features.edit` is false; the kernel sends a new card when a card's state changes, and old buttons get "already handled".
- `features.minEditIntervalMs`: the minimum interval between two edits of a message; streaming drafts update every `max(1000, minEditIntervalMs)` (Slack 2500, Lark 1500).
- `locale` (`"zh" | "en"`, the org's IM language): pick the extension's own fixed wording (buttons, fallback text) by it.
- `idempotencyKey` (optional): at most 40 `[A-Za-z0-9_-]` characters, the same on every retry of one logical message. Pass it through when the platform supports idempotent sending (Lark `uuid`; split messages use `<key>-<i>`), ignore it otherwise (Slack).
- With `features.cards` false, the kernel has already turned each card into Markdown via `renderCardAsText(card, locale)` and appended it to the text; the message has no `cards`. Model-controllable fields are in inline code / fenced code, so the converter must show code content as is. With `cards: true` you get `message.cards` and render native cards; a card you cannot render (e.g. a callback value over the limit) falls back to a link or text.
- With `features.threads` false, targets carry no `threadId` and replies go straight into the chat; each mention in a group then opens its own conversation.
- With `features.edit` false, no streaming draft is sent, only one message at the end.

### `sendFile` (optional file delivery)

Implement `sendFile` to let the bot deliver conversation artifacts (files the agent produced) as native attachments. Contract: `ChannelFile` / `ChannelSendFileArgs` in the SDK's `channel.ts`; design: core spec `2026-11-18-channel-file-delivery-design.md` (§4, §6).

- **Declare `features.files` iff `sendFile` is implemented**, with the platform's real bot limits: `maxBytes` for any file, and `imageMaxBytes` when images have a smaller cap (Lark images 10 MB, files 30 MB; Telegram photos 10 MB, documents 50 MB; Slack 1 GB). The kernel never hands over more than `maxBytes`, and sends `kind: "image"` only within `imageMaxBytes ?? maxBytes`; larger artifacts become a link in the text.
- **The kernel picks `kind`; do not re-derive it from the content type.** An `image` may fall back to a plain file when the platform refuses it as an image (unsupported format, dimensions); a `file` is never turned into an image.
- **One message per call**, one file per message. `data` is the whole file in memory. Return the platform's `messageId` if there is one (the kernel does not edit it).
- `idempotencyKey` has the same semantics as for `send`: pass it through where the platform supports it (Lark `uuid`), ignore it otherwise. `locale` picks your own fixed wording (a caption, if any).
- `file.name` is model-controlled: never interpret it as markup, a path or a mention; escape it like any model text and sanitise it for the platform's file-name rules before uploading.
- **Failure mapping** (`ChannelSendError`, same table as below): rate limit, 5xx, network -> `retryable`. A missing-permission error for uploads (Slack `missing_scope` on `files:write`, Lark scope errors on `im/v1/files`) is `reason: "rejected"`, **never `auth`**: `auth` stops the whole delivery of the conversation, text included, while `rejected` only turns this file into a link. Bad credentials in general are still `auth`; a gone target is `target_gone`; over the limit is `too_large`.
- **Never put an upload URL, token or response body in an error message or log**: multi-step uploads (Slack's `files.getUploadURLExternal` then a POST to the returned URL, then `files.completeUploadExternal`) return pre-signed URLs that are credentials. The error names the step and the platform error code only.
- Fakes: `startFakeChannelServer` has `POST /send-file` (recorded in its sent files, with `sha256`, `kind`, deduped by `idempotencyKey`); `startFakeLark` has `im/v1/images` and `im/v1/files` (`uploads`); `startFakeSlack` records `files`; `startFakeTelegram` accepts the multipart `sendPhoto` / `sendDocument` (recorded in `messages` with `file`). Cover in `plugins/<name>/test`: the kind mapping and image fallback, the size limits declared, the missing-permission case (`rejected`), and that no error text contains the upload URL or token.

### Failure classification (`ChannelSendError`)

| Situation | Throw | What the kernel does |
|---|---|---|
| rate limit, platform 5xx, network, timeout | `retryable: true`, with the platform's `retryAfterMs` | retry after backoff (capped attempts) |
| credentials invalid, permission revoked, app disabled | `retryable: false, reason: "auth"` | record the connection's `last_error`, stop this round for the conversation |
| bot removed from the group, group dissolved, user unreachable | `reason: "target_gone"` | stop this round for the conversation, not a poison event |
| content rejected by the platform | `reason: "rejected"` (the default) | skip after 3 failures, best-effort "please handle this on the web" reply |
| still over the limit after splitting / edit too long | `reason: "too_large"` | as above; on `update`, send a new message instead |

Other exceptions count as retryable (a limited number of times). Check with `isChannelSendError` (duck typing, not `instanceof`). The message carries only the step and the platform error code, **never tokens, request headers or response bodies** (`cause` may attach the original error, which must not contain credentials either; see Lark's header-free errors).

Sub-agents' approvals and questions arrive as ordinary `approval` / `question` cards in the parent conversation's thread; nothing changes for the extension.

## Card spec (`cards.ts`)

`ChannelCard` is produced by the kernel; the extension renders it natively:

| `kind` | Content | Interaction |
|---|---|---|
| `approval` | title, `toolName` (`<display name> [<tool>]`, just the name for a builtin; the display name comes from plugin and connector metadata, so escape it for Markdown / IM text; approval cards carry no `appName`), agent, argument preview (redacted by the kernel, ≤500 characters), optional `scopes`, `expiresAt`, `state`, `decidedBy`, `webUrl` | when `pending`, one approve button per scope + reject + web link; otherwise no buttons, only the state and a "details" link |
| `question` | `form` (`InputForm`), `state` (incl. `skipped`: the person replied instead), `answerSummary`, `webUrl`, optional `textReply` (`plain` in a DM, `mention` in a group thread) | when `questionRenderableInline(form, { textReply: card.textReply !== undefined })` (exactly one enum field, single-select ≤5 / multi-select ≤10; "other" only with `textReply`, and never as a button: Other is a plain reply) it is answered in the IM, else only the web link; a pending card with `textReply` adds `questionTextReplyHint(mode, locale)`; label states with your own table and fall back to `questionStateLabel(state, locale)` for one you don't know |
| `connect` | `appName` (escape it too), `url` | link button |
| `bind` | `text`, `url` | link button (sent only in direct messages) |

- Validate with `validateChannelCard(card)` (returns problems); URL fields are absolute http(s), at most 2000 characters.
- For fallback text always use `renderCardAsText(card, locale)`; never write your own.
- A click resolves into `CardAction { cardKind, cardId, action, scope?, answer? }`. **Button callback value**: encode everything needed (card id, action, scope, option value) into the button (a compact JSON array), since the extension doesn't remember what it sent and any replica must parse it; over the platform limit (Slack 2000; Lark unstated, take 2000) throw and give only the web link. Parse **strictly**: length, type, kind and scope item by item; invalid -> null and the click is ignored; only action ids with this extension's prefix are recognized.
- If you can, turn off interaction on forwarded cards (Lark `enable_forward_interaction: false`).
- The response to a click doesn't change the card; the kernel updates it per the new state.
