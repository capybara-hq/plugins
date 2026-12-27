# Writing extensions: ctx APIs, routes, setup checks and hooks

Part of [SKILL.md](../SKILL.md).

## When to use each ctx item

| Item | Purpose | Notes |
|---|---|---|
| `ctx.kv` | **Temporary, expiring** state: rate-limit counters, short caches, idempotency keys | `set` / `incr` must carry `{ ttlSeconds }`; `incr` adds only 1, there is no `incrBy`. **No durable data in kv** (business counters, accounting): it is gone when the TTL is up |
| `ctx.db` | Durable data | Kysely, already on this extension's schema; table names **without** a schema prefix; tables come from `migrations/` (`.agents/skills/writing-migrations`). Raw `` sql`...`.execute(ctx.db) `` does not go through `withSchema` and lands on `public`: use the query builder, or write `plugin_<name>.<table>` in the SQL |
| `ctx.queue` | Delayed / asynchronous / periodic jobs | `define(name, handler)` in `setup`; `add(name, data, { delayMs, jobId })`; a job may run on any replica, delivery is **at-least-once** (retried, at most 3 times), so handlers are idempotent; names and jobId contain no `:` |
| `ctx.lock` | Mutual exclusion | `acquire(key, { ttlMs })` returns a lease or `null`; long jobs `renew()`, and `release()` when done |
| `ctx.bus` | Cross-replica broadcast | `publish` / `subscribe` (returns a cancel function); messages can be lost, so never the only end signal |
| `ctx.http.route` | External interface | Mounted at `/plugins/<name><path>` (`member` / `admin`: `/plugins/<name>/orgs/:orgId<path>`); the kernel authenticates the caller per the route's `access` before the handler; see "Extension routes" |
| `ctx.provide` | Expose an extension point implementation | Must match `provides` |
| `ctx.tools` | Tools for agents | `register(spec, handler)` only in `setup`; model-visible name `<extension name>__<spec.name>`; **only available in orgs that enabled this extension**. See `.agents/skills/writing-tools`, reference `plugins/todo` |
| `ctx.ui` | Conversation-page panels / sections / inline cards, file previewers, org pages under "Extensions" | `view` / `action` (only in `setup`; honor `signal`, 5 s timeout), `invalidate` (across replicas), `verifyEmbedToken`. See `.agents/skills/writing-extension-ui` |
| `ctx.setup` | Live check rows of the plugin's setup guides | `check(id, { place, run })` only in `setup`, `id` listed in `permissions.setupChecks` (`perm-setup-check`). See "Setup checks" below; reference `plugins/slack/src/setup-checks.ts` |
| `ctx.storage` | Files, large objects (isolated per org) | Needs `permissions.storage`; every method's first parameter is `orgId` (a UUID); keys land under `plugins/<plugin name>/<orgId>/`, invisible to other extensions and the kernel; a key must not be empty, start with `/`, have `.` / `..` segments, `\`, control characters or `${`, and is at most 1024 bytes with the prefix, else `StorageKeyError`; presigned `ttlSeconds` is clamped to 1..604800; `presignPut` returns `{ method, url, headers, fields? }` (send a PUT or a POST form by `method`; the store limits the size); `presignGet` for downloads (user-uploaded content `inline` only for images / PDF); the kernel purges a deleted org's objects. See `.agents/skills/writing-object-store-providers` |
| `ctx.secrets` | Store and fetch secrets per org | Stored encrypted |
| `ctx.net` | Outbound HTTP to a URL a person supplied (a connector endpoint, an org-overridable base URL) | `fetch(url, init?, { orgId? })`, no permission needed: https to public addresses; internal endpoints and plain http only where a super admin allowed them for `orgId`; redirects never followed. A refusal is a `NetDeniedError` (`code`, `host`): detect it with `isNetDeniedError` (by name) and map it to your actionable error naming the host. Fixed vendor hosts and URLs only the super admin can set may keep the global `fetch`. Needs the SDK release that ships it as the manifest's minimum `sdk` |
| `ctx.config` / `ctx.log` | Deployment config / logs | `ctx.config` is a getter (read hot fields at the point of use); no secrets in logs |

### Brokered and pass-through providers

- **Connectors (`connector@1`)**: `ctx.provide(CONNECTOR_EXTENSION_POINT, connector)`; deployment-level, the kernel manages tool snapshots, credentials and approval. Open a session per use and close it; call `auth()` before every outbound request; on 401 retry once after `onUnauthorized()`; never follow redirects; no credentials in errors or logs. See `.agents/skills/writing-connectors` (`plugins/connector-mcp`, `plugins/connector-openapi`).
- **Devices and object storage (`device-provider@2` / `object-store@1`)**: brokered; other extensions cannot `requires` them. `device-provider@2` is multi (several device providers coexist, each device bound to its own); `object-store@1` is single-select (a deployment installs one). A provider implements only the primitives; lifecycle, locks, prefix isolation and cleanup are the kernel's. See `.agents/skills/writing-device-providers` (`plugins/device-docker`, `plugins/device-e2b`) and `.agents/skills/writing-object-store-providers` (`plugins/object-store-s3`).
- **Channels, login, directory (`channel@1` / `identity-source@1` / `directory@1`)**: an IM extension usually provides all three. Long connections and leader election, inbound dedupe and durable queueing, outbound redelivery and card-action authorization are the kernel's; the extension only converts protocols. The identity key `<plugin name>:<tenant id>` + platform user id must agree in all three; acknowledge only after `onEvent` resolves; escape model text against @everyone; a directory that cannot be listed completely must throw. See `.agents/skills/writing-channels` (`plugins/slack`, `plugins/lark`).

### Extension routes (`ctx.http.route`)

`ctx.http.route(method, path, (req: Request, caller: RouteCaller) => Promise<Response>)`; extensions do not depend on Nest.

- **Path syntax is Fastify's** (find-my-way), relative to the extension prefix: `route("GET", "/items/:id", …)` matches `/plugins/<name>/items/42`; `*` works; matching ignores the query string. Trailing slashes matter (`/count` and `/count/` differ).
- **The handler gets only a Web `Request`, no parsed parameters**: read `new URL(req.url).pathname` / `searchParams` yourself.
- **The body is raw bytes** (no JSON / form parsing; webhook signatures can use them directly); GET / HEAD carry no body. **Body limit 1 MiB**: beyond it the kernel answers 413 `payload_too_large` and the handler is never reached.
- **HEAD is treated as GET** when there is no HEAD route (`req.method` stays `"HEAD"`, no body is returned).
- Unmatched -> 404 `not_found`; the handler throws -> 500 `internal` (logged, not echoed).
- **Every route declares `access` in `permissions.http`** (the route's access comes only from the manifest entry with the same method and path; a missing or unknown value is refused at import and by `capybara-plugin check`). The kernel enforces it before the body is read and before the handler runs; a refusal never reaches the handler. Core's spec: `docs/superpowers/specs/2026-11-15-extension-route-auth-design.md`.

  | `access` | Who may call | Mounted at | `caller` |
  |---|---|---|---|
  | `public` | anyone | `/plugins/<name><path>` | `{ access: "public" }` |
  | `embed` | a valid embed token of this extension (Bearer or `?token=`) | `/plugins/<name><path>`, path under `/ui/` | `{ access: "embed", scope: "org", orgId, accountId, role, contribution, conversationId?, exp, config }` or `{ access: "embed", scope: "platform", accountId, role: "superAdmin", contribution, exp }` |
  | `member` | a member (role >= member) of the org in the URL, the extension enabled there | `/plugins/<name>/orgs/:orgId<path>` | `{ access: "member", orgId, accountId, role, config }` |
  | `admin` | as `member` with role >= admin | `/plugins/<name>/orgs/:orgId<path>` | `{ access: "admin", orgId, accountId, role, config }` |

- **`member` / `admin` take only `Authorization: Bearer cap_pat_...`** (a personal API token; no session cookies, service tokens 403). No or an invalid token is 401 `auth.required`; a non-member, an org where the extension is off or a deleted org 404 `org.not_found`; a lower role 403 `forbidden`; an org whose effective config is invalid 409 `extension.needs_config`.
- **Trust only `caller`**: take the org from `caller.orgId`, never from the URL, query or body. `config` is the effective config for that org. An embed token is not bound to one route (any `embed` route accepts any valid token of the extension), so check `caller.contribution` and `caller.role` yourself for role- or contribution-specific data; a long handler (SSE) ends at `caller.exp`.
- **Path rules**: `embed` paths start with `/ui/`; `member` / `admin` paths contain no `:orgId` parameter; no path starts with `/orgs/` (reserved for the org mount). An embed UI contribution's `path` is a `GET` with `access: "public"` (the iframe loads the page before it holds a token).
- **Public writes are throttled**: `public` POST / PUT / DELETE get 300 requests per minute per client IP per extension (429 `rate_limited`). A `public` webhook still verifies signatures itself.
- **The handler never sees kernel credentials**: the session cookies (`cap_at` / `cap_rt`) and an `Authorization` header carrying a kernel token (`cap_pat_` / `cap_svc_`) are stripped before forwarding; an embed token stays.
- Response status and headers (including several `set-cookie`) pass through; the body may stream.
- `req.signal` aborts when the client disconnects early, on revocation and **on shutdown** (all in-progress requests abort together): a long connection (SSE) unsubscribes and ends on it; put work that must finish into a queue.
- Embed routes live under `/ui/` and are reached through the web app's `/plugin-ui/<plugin>/...` proxy; see `.agents/skills/writing-extension-ui`.

### Setup checks (`ctx.setup.check`)

A setup guide's `::check <id> <label>` line (writing-plugins) is a live row the kernel runs only when
a person or an agent asks, then caches (5 minutes), single-flights and redacts. Register each plugin
check in `setup` with `ctx.setup.check("<id>", { place, run })` and list the id in
`permissions.setupChecks` (`^[a-z0-9][a-z0-9-]{0,47}$`, <= 32; never blocks loading). `run` gets
`{ orgId, config, locale, mode, target, signal }`: a `channel-connection` target carries the
connection config as `verify` gets it; a `connector` target only ids and the manual OAuth client id
(never the client secret or a member's token). It returns `{ status: "ok" | "failing" | "unknown",
reason?: { en, zh? }, fix?: { en, zh? } }` (plain text, 300 / 500 characters; `failing` needs a reason
and should have a fix; `unknown` is never something the person must act on, e.g. rate limits or an
outage). Rules: read only and cheap (one or two calls), pass `signal` to every request, no retries,
**never put a token or secret in `reason` / `fix`** (echo only codes you have checked, such as
Slack error codes). Test the checks against the fake third party of `@capybara-hq/testing` and
assert every result passes `validateSetupCheckResult` and holds no token (`plugins/slack/test/setup-checks.test.ts`).

### Hooks (`ctx.hooks`)

`ctx.hooks.on(mount, handler, { mode })`, only during `setup`, on mounts declared in `permissions.hooks` (and, for `mode: "policy"`, in `permissions.policyHooks`). Hooks observe or deny; they never rewrite a request or a result. They fire only for orgs that enabled the extension, in chat and sub-agent conversations, never in eval replays (except `usage.report`, below). Payloads are deep-frozen copies.

- **Registration.** The mounts are `model.request`, `model.response`, `tool.preExecute`, `tool.postExecute` and `usage.report` (`HOOKS_AVAILABLE`). `ctx.hooks.on` throws after `setup`, for an unavailable mount, a non-function handler, a `mode` other than `"observe"` / `"policy"`, or `mode: "policy"` outside `model.request` / `tool.preExecute`. An undeclared mount or policy hook throws `ExtensionPermissionError` and reports `perm-hooks`. Hooks are sensitive at review.
- **Policy hooks** (`model.request`, `tool.preExecute`) run serially by extension name (registration order within one) before the call; `{ deny: reason }`, an error or a timeout (`hooks.timeoutMs`, which limits every hook call) blocks it and stops the chain. The model sees your reason (sanitized, at most 500 characters) or a generic sentence for an error or timeout; the raw error goes only to the `hook.denied` audit row.
- **Policy hooks fail closed.** While your extension is enabled and approved with a mount in `permissions.policyHooks`, a replica where it is not loaded (setup failed, pending configuration, dependency missing) denies every call on that mount for orgs that enabled it (`The <plugin> policy check is unavailable`). So declare `policyHooks` exactly for the mounts you register policy hooks on.
- **Observe hooks** are fire-and-forget, capped at 64 in flight per extension and replica (extra calls are dropped), also run for denied calls; their verdicts, errors and timeouts are ignored.
- **Denials are logged** (`hook.denied` audit row; a `hook_denied` event on a tool call or model step) and sticky: a resumed or retried step is denied again without rerunning hooks. A user abort is never a denial.
- **`model.request`** fires once per attempt of a step (`purpose: "step"`), once per compaction call (`"compaction"`) and once per title call (`"title"`, `runId` "", `step` 0). A denied compaction only skips compaction; a denied title call skips the title. The payload carries **no media bytes and no attachment ids**: every image or document block is `{ type: "media_omitted", kind, mediaType, size }`.
- **`model.response`** fires after a sent call finished or failed; not for a call the user aborted mid-stream, nor one never sent (denied, failed before sending).
- **`usage.report`** gets every logged `usage` event **at least once** (retries on any replica), so the handler is **idempotent by `eventId`**; `purpose` tells step, compaction and title calls apart; full-run eval replays are reported with `conversationKind: "eval"`. Declare `usage.report` only when you always register the handler: a loaded extension without one is dropped as a target.
- **`tool.preExecute`** runs after the tool policy and approval, before the call starts; a denial becomes the call's result (`Tool call blocked by the "<plugin>" policy hook: ...`). **`tool.postExecute`** gets the result as the model sees it (after output spilling) and is observe-only.
- **Sub-agents** fire hooks like a chat, with the running agent's `agentId` / `agentVersion` and `parent: { conversationId, runId, callId }`; their `usage.report` payloads carry the same `parent` so a meter can attribute tokens to the parent run. The parent's `Agent` call fires `tool.preExecute` (deny it to refuse a dispatch; the input includes `subagent_type`) and `tool.postExecute`. A person's forked skill (`/name` with `context: fork`) is not a tool call: `tool.preExecute` does not see the dispatch (`callId` is `skill-<seq>`), though the child's own calls are hooked.
- Hooks live on the extension instance: upgrade or disable drains in-flight hook calls, and a policy hook revoked mid-call reruns once on the new instance.

### Durable counters and idempotency (reference example-counter)

- Durable counters go in `ctx.db`; multi-step changes in one request are one transaction: `ctx.db.transaction().execute(async (trx) => { ... })`. "Add N at once" uses SQL (`n = n + N`), never a loop of `kv.incr`.
- A reasonable use of kv (with TTL): `await ctx.kv.set(`seen:${eventId}`, "1", { ttlSeconds: 600 });` (short-lived idempotency key / rate limit / short cache).
- Idempotent queue handlers: generate a `jobId` when enqueuing (`crypto.randomUUID()`, no `:`) and put it in both the data and `opts.jobId`; give `job_id` a unique constraint; the handler does `INSERT ... ON CONFLICT (job_id) DO NOTHING RETURNING id` in one transaction and **only performs side effects if the row was really inserted**.

Any lasting side effect that "ends by relying on some signal" must have a maximum lifetime (TTL) and end itself.
