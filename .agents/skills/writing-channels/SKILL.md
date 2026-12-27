---
name: writing-channels
description: 'Use when creating or modifying an IM channel, third-party login, or directory sync extension (channel@1, identity-source@1, directory@1, e.g. plugins/slack, plugins/lark): identity key conventions, inbound ack and reconnection, webhooks, send/update/sendFile, cards, security rules, PKCE and ID tokens, directory sync, and fake or live tests.'
---

# Writing channel, login and directory extensions

An IM platform is usually one extension offering all three extension points, sharing **the same identity key**:

| Extension point | Contract (SDK) | Config level | Enabled per org |
|---|---|---|---|
| `channel@1` (bot) | `channel.ts`, cards in `cards.ts` | one per **channel connection** (`connectionSchema`, created by an org admin under "Channels") | yes (`orgScoped`) |
| `identity-source@1` (web login) | `identity.ts` | **deployment-level** (`config.deployment`, turned on in the extension page's 登录 (Sign-in) section or with `login-sources.update`) | no |
| `directory@1` (directory sync) | `directory.ts` | **`directory` deployment key** (overridable by default: an org saves its own copy; read from the per-call `config`) | yes (`orgScoped`) |

General extension authoring (manifest, two-level config, multi-replica rules, approval) is in `.agents/skills/writing-extensions`; this skill covers what is specific to these three extension points. The kernel side (gateway role, leader election and sharing, durable queues, dedupe, the webhook route, the login flow, the directory sync guards) is core's: [writing-channels in core](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-channels).

Reference implementations:

- `plugins/slack`: Socket Mode, Block Kit, Sign in with Slack (OIDC, validating the ID token), `users.list` directory, webhook inbound.
- `plugins/lark`: the Lark long connection (official SDK `WSClient`), JSON 2.0 interactive cards, OAuth authorization code + PKCE, a directory traversed by department, webhook inbound.
- `plugins/telegram`: a channel only (no login, no directory): Bot API long polling (`getUpdates`, offset confirmed after `onEvent`) or webhook (`secret_token`), inline keyboards with callback payloads kept in kv behind a short token (64-byte limit), thread records in kv, no anonymous guests (sender tenant `global` vs `verify` tenant `bot<id>`).
- The `fake-im` extension of `@capybara-hq/testing` (`fakeExtensionDir("fake-im")`): the minimal shape against `startFakeChannelServer`; read it before the real extensions.

The plugins' READMEs (`plugins/slack/README.md`, `plugins/lark/README.md`, `plugins/telegram/README.md`) list the platform doc source and every trade-off; follow that granularity for a new platform.

## Identity key (look at this first)

- An identity is `"<plugin name>:<tenant id>"` + the platform user id. Login, channel inbound and directory must all derive **the same** key, so one person maps to exactly one identity and one account (Slack: `slack:<team id>` + `U…`; Lark: `lark:<tenant_key>` + `open_id`).
- The tenant definition must agree in all places: the `tenantId` returned by `verify`, the inbound `sender.tenantId`, `ExternalIdentity.tenantId`, `DirectoryMember.tenantId`. Slack uses the team id (under Enterprise Grid the workspace team, **not** the enterprise `E…`, else one person splits in two); Lark uses `tenant_key`.
- For platforms whose user ids differ per app (Lark's `open_id`): login, bot and directory must be the same app; check this automatically where possible (see the Lark README).

## Security rules (every channel extension)

- **Model text must not @ everyone or anyone**: escape the platform's control sequences when converting. Slack: escape `&`, `<`, `>`, percent-encode `<`, `>`, `|` in link addresses, so the model can't write `<!channel>` / `<!here>` / `<@U…>`; Lark: turn `<` and `&` outside code into entities, backslash into `&#92;`, split `<at` inside code, so the model can't write `<at id=all>`. Escape card titles, argument previews, display names and fallback text the same way.
- **Link allowlist**: only `http(s)://` (Lark adds `mailto:`) become links; `javascript:`, private protocols, images and reference-style links stay plain text. Card link buttons use only http(s).
- **Credentials stay out of logs and errors** (tokens, App Secret, client secret: not in logs, error messages or `last_error`). The kernel's redaction of `secret()` fields is only a backstop.
- All credentials come from config, so the extension needs no `permissions.secrets`; `permissions.network` lists fixed domains (display only, no wildcards; when the WSS host is assigned by the platform, list the main one or none).

## What the kernel guarantees (never do these yourself)

- **Long connections run on the gateway role, one holder per connection** (a Redis lease, taken over by another replica when the holder dies, with fair sharing across gateway replicas); a disabled, deleted or re-credentialed connection is disconnected and reconnected by the kernel.
- **Durable inbound and outbound**: inbound is processed from a queue with retries; outbound resumes by conversation event sequence after a crash without duplicates; streaming drafts, finalization and card updates are orchestrated by the kernel.
- **Dedupe**: inbound by `messageId` / `eventId`, outbound by `idempotencyKey` and the delivered sequence.
- **Card actions are re-authorized**: the clicker is mapped to an account and checked by the approval / question service; unbound people get a binding card in a direct message.
- **Identity resolution, binding, anonymous guests and fixed wording** (i18n by the org's `locale`).

So an extension **keeps no shared state across calls** (module-level Maps, in-process events and timers are blocked by `pnpm check`). The only allowed in-process caches are read-only lookups that are "correct even if lost", created in the factory function with a size cap and expiry (e.g. a display-name cache of 10 minutes / 1000 people, a tenant token cache until 3 minutes before expiry).

## References

| Reference | When to open |
|---|---|
| [references/channel-contract.md](references/channel-contract.md) | `channel@1` interface, inbound event conventions, `connect` ack and self-managed reconnection, webhook inbound, `send`/`update`/`sendFile`, `ChannelSendError`, and native `ChannelCard` spec |
| [references/identity-and-directory.md](references/identity-and-directory.md) | `identity-source@1` (SSO, PKCE, ID token verification, `tenant`, `IdentitySourceRefused`) and `directory@1` (pagination, `configured`, incomplete-listing errors, rate-limit budget) |
| [references/testing.md](references/testing.md) | `startFakeChannelServer` / `startFakeSlack` / `startFakeLark` / `startFakeTelegram`, unit/webhook/dual-replica/same-identity tests, and `CAPYBARA_TEST_*` live test env vars |

## New channel extension checklist

1. Write the README first: app creation steps and the permission (scope) table, the doc source and lookup date of every trade-off, acknowledgement / reconnection / rate limiting / length / error mapping, and items to confirm in a real integration.
2. Manifest: `provides` the extension points needed, `permissions.network`, `config.deployment` (login fields `platformOnly`; the `directory` key overridable; `configured` when its fields are optional), and the channel connection config in `connectionSchema`.
3. Implement per the conventions above, with escaping and the link allowlist in their own file with unit tests.
4. Fake server: if the platform protocol can be fully simulated, simulate it (Lark's protobuf frames) so tests run the real SDK; a new fake platform belongs in `@capybara-hq/testing` (a PR in core).
5. A dual-replica case for the same identity in all three places.
6. `pnpm lint && pnpm typecheck && pnpm check && pnpm exec vitest run plugins/<name>`.
