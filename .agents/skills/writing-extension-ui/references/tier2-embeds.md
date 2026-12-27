# Writing extension UI: Tier 2 embeds, proxy and bridge

Part of [SKILL.md](../SKILL.md).

## Tier 2: embeds

The extension's page is placed in the web app's sandboxed iframe (`sandbox="allow-scripts allow-forms"`, no `allow-same-origin`, so an opaque origin) and cannot read the outer page or cookies.

### Embed tokens

- The web app obtains a token for a contribution (a conversation embed carries its `conversationId`) and loads `src` = `/plugin-ui/<plugin>/<path with the leading /ui/ removed>` (e.g. `/plugin-ui/example-board/board`). At signing the kernel has verified that the extension is enabled, the contribution is an embed, and the caller can access the conversation.
- A token is stateless and signed with the master key; valid for 300 seconds (`EMBED_TOKEN_TTL_SECONDS`). Its claims are `EmbedClaims`: `plugin`, `orgId`, `accountId`, `role`, `conversationId?`, `contribution`, `exp` (and `fileId` for a previewer).
- **Data routes declare `access: "embed"`; the kernel verifies the token before the handler runs** (Bearer, or `?token=` where a header cannot be set) and an invalid one never reaches it (401 `auth.required`). The handler gets `caller`: `{ access: "embed", scope: "org", orgId, accountId, role, contribution, conversationId?, exp, config }` (a `platform.page` token: `scope: "platform"`, no `orgId`, `conversationId` or `config`). The kernel accepts only tokens signed for **this extension**, and checks every time (uncached) that the extension is still enabled in the org, the org exists, and the account is active and still a member: disabling, leaving or deactivation invalidates issued tokens at once. `caller.role` is the current one; an org-page token is refused after the caller is demoted to guest. **Take org, account and conversation only from `caller`**, never from request parameters. A token is not bound to one route: any `embed` route of the extension accepts any valid token of the extension, so check `caller.contribution` and `caller.role` for role- or contribution-specific data. A conversation token scopes data by `conversationId`; an org token (no conversation) must not see data inside conversations (example-board's `scoped()`). `ctx.ui.verifyEmbedToken(token)` stays for tokens used elsewhere.
- The kernel's `/api` never accepts embed tokens; the worst outcome of a leak is calling **this extension's** data routes as that user within 300 seconds.

### What the `/plugin-ui` proxy lets through

The web app's `/plugin-ui/<plugin>/<rest>` forwards to the kernel's `/plugins/<plugin>/ui/<rest>`:

- Only GET / POST (OPTIONS answers 204); malformed names or path segments are 404 without forwarding; undeclared routes 404.
- **Request headers**: `accept`, `accept-language`, `cache-control`, `content-type`, `if-modified-since`, `if-none-match`, `last-event-id`, `x-forwarded-for`. No cookies, no CSRF header. **`Authorization` only as a Bearer in the embed-token shape**.
- **Response headers**: `content-type`, `cache-control`, `etag`, `last-modified`, `expires`, `vary`, `content-language`, `x-accel-buffering`, `retry-after`; everything else (`Set-Cookie`, HSTS, `Link`, …) is dropped. A 3xx `Location` survives only if it stays under `/plugin-ui/<this plugin>/`.
- **Caching is private only**: a request that forwarded a token is `no-store`; otherwise `public` / `s-maxage` / `proxy-revalidate` are removed and `private` prepended (default `no-store`).
- Every response gets a CSP (`default-src 'self'`, inline scripts and styles allowed, `connect-src 'self'`, `frame-ancestors 'self'`, `base-uri 'none'`, `object-src` / `frame-src 'none'`, `worker-src blob:` (every embed may start workers from `blob:` URLs, for off-main-thread parsing; the file previewer is the reference user), and **`sandbox allow-scripts allow-forms`**), `nosniff`, `Referrer-Policy: no-referrer`. Bodies stream (SSE works).
- So use **relative addresses** in the page (`fetch("cards")`, `<script src="board.js">`); external resources are blocked by the CSP.

### The message bridge (`postMessage`, protocol `capybara-embed/1`)

- **Outer -> iframe**:
  - `init` (token, `locale`, `theme`, the `--cb-*` design tokens, `context: { orgId, conversationId? }`) is **sent only on the iframe's first `load`**.
  - `token`: renewal before expiry.
  - `theme`: when the outer theme switches.
- **A second `load` of the iframe counts as having left the extension page** (whole-page navigation, a form submit navigation, assigning `location`): the outer page stops talking to it and remounts the iframe at the original `src` (at most 3 remounts in 10 seconds, then an error until "Retry"). So:
  - **Use the History API for multiple pages** (`history.pushState` plus a front-end router), not whole-page navigation.
  - **Never navigate before `load`**: no redirects while loading, no `location.replace`, no `<meta http-equiv="refresh">`; route-level redirects stay under `/plugin-ui/<plugin>/`.
- **iframe -> outer** with `window.parent.postMessage(msg, "*")` (an opaque origin cannot name a targetOrigin); the outer page validates with `parseEmbedChildMessage` and ignores anything else:
  - `resize { height }`: 0-10000, clamped to 120-4000 pixels.
  - `navigate { path }`: only an in-site path (such as `/chat/<id>`): one leading `/`, no `//`, backslash or control characters; no `.` / `..` segments (including `%2e`), no `%2f` / `%5c` / `%00`-`%1f` / `%7f`; unchanged by URL normalization; <= 2000 characters; non-ASCII through `encodeURIComponent` first.
  - `toast { text }`: non-empty, <= 500 characters, plain text.

### Pages and data

- **Static pages and scripts carry no data** and are `public` GETs (an iframe loading `src` cannot send `Authorization`, and the token arrives only with `init`); data comes only through `embed` routes. Send the token as `Authorization: Bearer <token>`; the kernel also accepts `?token=`, but use it only where a header cannot be set (a URL ends up in history and proxy logs).
- Build the DOM with `textContent`; no data through `innerHTML`. Styles use `var(--cb-*, fallback)`, written to `:root` on `init` / `theme`.
- **Real-time refresh goes through `ctx.bus`, subscribed per request**: in an SSE route `await ctx.bus.subscribe(topic, ...)`, and unsubscribe when `req.signal` aborts or in the `ReadableStream` `cancel`; end the stream at `caller.exp` (the page reconnects with the renewed token, so permissions expire with it). Heartbeats wait with `AbortSignal.timeout` inside the request, not a timer; no module-level subscription table. The page reads the stream with `fetch` (`EventSource` cannot send `Authorization`). The writer publishes once and streams on every replica receive it.
- `req.signal` aborts only if the client disconnects before the response is fully written.
