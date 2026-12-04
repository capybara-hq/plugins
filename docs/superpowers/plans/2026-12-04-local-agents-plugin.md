# Local agents plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person picks their own Claude Code, Codex or Antigravity on the new conversation page
and chats with it from the web or the mobile app: `device-local` forwards host services and their
events, and a new `local-agents` plugin runs a host device service that drives the installed CLIs
and mirrors each session into an external conversation.

**Architecture:** The plugin declares a host device service `agents` (Node daemon bundled like the
`browser` daemon). The daemon keeps sessions (one driver per session: `claude` stream-json,
`codex app-server`, `agy acp`), writes a per-session event log in its state directory and emits
service events (core plan 1) for output, activity, permission requests and turn ends. The plugin
provides `conversation-target@1` (core plan 2): `targets()` asks each personal device's daemon what
is installed; `start/send/answer/stop/deleted` call the daemon with the kernel-issued person handle;
its `onServiceEvent` handler mirrors events with `ctx.conversations.appendExternal /
setExternalState / streamExternalText`. A plugin page lets the person add agents and set defaults.

**Tech Stack:** TypeScript, plugins repo (pnpm, vitest, esbuild for the daemon), `@capybara-hq/plugin-sdk`
and `@capybara-hq/plugin-client` from npm `next`.

**Spec:** core `docs/superpowers/specs/2026-12-01-local-agents-design.md` (Part 4; calls 3, 5, 6, 7,
8, 11, 12). Plan 3 of 5. Core plan 1 (host device services, core #1271) and plan 2 (external
conversations, core #1296) are merged and released as the npm prerelease this plan pins in Task 1.
The collaboration MCP and peer tools are plan 4.

## Maintainer decisions (2026-12-04)

- Local agents appear on the new conversation page only after the person adds them per device on
  the plugin page (no auto-listing of detected agents).
- Free mode (no project chosen) runs the agent in the person's home directory (`~`).
- The end-to-end smoke tests all three CLIs with the maintainer's real accounts.
- Usage limits are in this plan (moved from plan 5): per device and agent, the weekly and 5-hour
  windows with reset times, shown on the plugin page.
- Usage refresh rate (2026-12-04): passive reads (opening the new conversation page or the plugin
  page, i.e. `targets()` and the page's `usage` query) use the cached usage and refresh it in the
  background only when it is older than 10 minutes; the page's "refresh usage" button always
  refreshes, whatever the cache age.
- The new conversation page shows a short remaining-usage hint next to each local agent (e.g.
  "每周剩 8%"). The SDK's `TargetDeviceOptions` has no field for it yet: core adds an optional
  `hint?: LocalizedName` per device in plan 4 (released with it); until then the plugin computes
  the hint and keeps it ready to set.
- Adding an agent is validated: not installed, not logged in, too old and device offline refuse
  the add with the fix; consent missing or a platform/org outside-sandbox cap add it as pending
  with the step to take, and it becomes ready by itself once resolved.

## Global Constraints

- SDK, kernel, testing, plugin-tools and model-fake come only from npm (`next`); one SDK instance
  through the `pnpm-workspace.yaml` overrides; never `workspace:`, `file:` or `link:` to core.
- The daemon never reads `~/.claude`, `~/.codex` or Antigravity's credential files; it only spawns
  the binaries found on the login `PATH` (`claude`, `codex`, `agy`).
- Host spec: `{ name: "agents", runtime: "node", entry: "daemon.mjs", args: [], files, host: true }`,
  no `env`; permissions `deviceAccess: { services: ["agents"], hostServices: ["agents"] }`.
- Every target call uses the call's `person` handle with the conversation's `deviceId`
  (`{ person, deviceId }`); the page uses the handle the kernel gives `ctx.ui.query/action`.
- External events stay within `EXTERNAL_EVENT_LIMITS` (ids `[A-Za-z0-9_-]{1,128}`, ≤ 8 options,
  option ids ≤ 64, ≤ 128 KiB per event, ≤ 1 MiB per append call); the daemon splits or trims.
- Event mirror rules (spec call 7): completed assistant messages, tool activity summaries,
  permission requests, turn ends; partial text only through `streamExternalText`.
- Permission requests go to the person (call 8): `external_request` with the driver's options;
  answers come back through `answer`. The plugin never decides one itself.
- Data in schema `plugin_local_agents`; every table has `org_id` and `account_id`; migrations
  expand-only.
- English code and model-facing text; UI copy zh + en (zh 本地智能体, never 企业 or the Latin
  `agent`); the page uses only `@capybara-hq/plugin-client` design re-exports.
- Every published plugin change has a changeset; the new plugin's marketplace entry comes from
  `pnpm check:marketplace --write` via the Version Packages flow, never by hand.

## Review Focus

1. `claude` / `codex` / `agy` is not installed or not logged in on the machine: the target lists
   the device with that agent `ready: false` and a reason, and a start answers a clear failed turn,
   never a hang. (Tasks 4, 5)
2. The daemon restarts (machine reboot, `capybara-device` restart) while a session is idle: the
   next message resumes the session where the agent supports resume, else the conversation shows
   an ended turn saying the session could not be resumed. (Tasks 3, 4)
3. The agent emits a very long tool output or message: events are split or trimmed to the limits,
   the conversation still renders, nothing is lost silently (trimmed text says so). (Task 3)
4. Two conversations on the same machine run at once: their events never mix. (Tasks 3, 5)
5. The person revokes consent on the machine mid-session: the next call fails with the
   `host_consent_missing` message naming the allow command, and the conversation shows it. (Task 5)

---

### Task 1: Pin the core prerelease

**Files:**
- Modify: `pnpm-workspace.yaml` (overrides), root `package.json` (devDeps), `pnpm-lock.yaml`
- Modify: every plugin whose `sdk:` / peer range must move (`pnpm check` names them)

**Interfaces:**
- Produces: SDK, kernel, testing, plugin-tools, model-fake (and plugin-client if released) pinned
  to the versions the core Version Packages release published (the controller passes the exact
  versions).

- [ ] **Step 1:** Bump the pins in one lockfile change; `pnpm install`.
- [ ] **Step 2: Run** `pnpm typecheck`, `pnpm check`, `pnpm test` → PASS (fix only what the bump breaks; report each fix).
- [ ] **Step 3: Commit** `chore: use the core prerelease with host services and conversation targets`.

### Task 2: `device-local` forwards host services and their events

**Files:**
- Modify: `plugins/device-local/src/provider.ts` (`ensureService` ~:621-690), `src/frames.ts` (`ServiceBody` :190-215, `serviceFailure` :231-259), `src/hello.ts` (`createDialInHandler` :186, `onFrame` :256-285)
- Add: `.changeset/device-local-host-services.md`
- Test: `plugins/device-local/test/services.test.ts`, `test/hello.test.ts`, `test/kernel.test.ts`

**Interfaces:**
- Consumes: core device ops `service.ensure` with `host: true` on the body, error kind
  `consent_needed { key, digest }`, machine frame `{ op: "service.event", name, seq, body }`, op
  `service.event.ack { name, seq }`; SDK `ctx.devices.serviceEvent`, `DeviceAccessError`.
- Produces:
  - `ensureService` forwards `host: true` when `spec.host`, sends no `env` for host specs, skips
    the project-reach `admit` for host specs (the kernel's host gate decides).
  - `consent_needed` → `throw new DeviceAccessError("host_consent_missing", …)` (the kernel
    rewrites the message).
  - `onFrame` branches `service.event` before `parseDeviceFrame`: `await
    ctx.devices.serviceEvent({ deviceId, service: name, seq, body })`, then request
    `{ op: "service.event.ack", name, seq }`; on rejection no ack (the device resends).
  - The stored hello keeps the `hostServices` feature.

- [ ] **Step 1: Failing tests**: `forwards host on ensure and sends no env`; `maps consent_needed to host_consent_missing`; `relays a service event and acks after it is stored`; `does not ack when serviceEvent rejects`; `keeps hostServices in the stored hello features`.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/device-local/test/services.test.ts plugins/device-local/test/hello.test.ts` → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests, `plugins/device-local/test/kernel.test.ts`, `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(device-local): forward host device services and their events`.

### Task 3: `local-agents` plugin scaffold and daemon core

**Files:**
- Create: `plugins/local-agents/{package.json, .capybara-plugin/plugin.json, src/index.ts, src/service.ts, build-ui.ts, daemon/cli.ts, daemon/main.ts, daemon/sessions.ts, daemon/events.ts, daemon/protocol.ts, test/daemon/*.test.ts}` (mirror `plugins/browser` layout: `build:ui` / `build:daemon`, `ui/` gitignored, `files: ["dist","ui"]`)
- Add: icon via `pnpm icons:generate`; `.changeset/local-agents.md`

**Interfaces:**
- Produces:
  - Manifest: `provides: ["conversation-target@1"]`, permissions as in Global Constraints plus `client: true`, `ui: { components: ["agents"] }`, `migrations` (Task 5).
  - `serviceSpecLoader(): () => Promise<DeviceServiceSpec>` (host spec, files from `ui/service/`).
  - Daemon request protocol (JSON bodies, one reply each): `usage { kind }` → Task 4's normalized usage; `detect` → `{ agents: { kind: "claude"|"codex"|"agy"; installed: boolean; version?: string; loggedIn: boolean | null; reason?: string; models: {id,label}[]; efforts: string[]; modes: {id,label}[] }[] }`; `start { conversationId, kind, cwd: string | null, model?, effort?, mode?, text, messageId }` (`cwd` null = free mode: the person's home directory); `send { conversationId, text, messageId, interrupt }`; `answer { conversationId, requestId, optionId }`; `stop { conversationId }`; `delete { conversationId }`; plus the kernel's roll check (`busy` while any turn runs) and conversation-deleted notice (→ `delete`).
  - `SessionStore`: per conversation a directory under the state dir with `meta.json` (kind, cwd, driver session id, options) and `events.jsonl` (append-only).
  - `EventEmitter` over `DEVICE_SERVICE_EVENT_SOCKET_ENV` sending frames whose body is JSON `{ conversationId, events: ExternalEvent[] } | { conversationId, state } | { conversationId, delta: { messageId, text } }`, each kept within the limits (long text split into continuation messages with ids `<id>-<n>`; tool output trimmed with "… (N more characters on the device)").
  - A `Driver` interface `{ start(opts): Promise<void>; send(text, interrupt): Promise<void>; answer(requestId, optionId): Promise<void>; stop(): Promise<void>; resume(sessionId): Promise<boolean> }` emitting normalized driver events; Task 4 implements it; this task ships a `fake` driver used by tests.

- [ ] **Step 1: Failing tests** (`test/daemon/*`, speaking the socket framing like `plugins/browser/test/daemon/helpers.ts`): `detect lists the three kinds`; `start/send with the fake driver emit message, activity and turn events in order`; `two sessions never mix events`; `long text is split and long output trimmed within the limits`; `roll check is busy while a turn runs`; `conversation-deleted removes the session directory`; `restart resumes an idle session or emits a failed turn`.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/local-agents` → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests, `pnpm --filter @capybara-hq/plugin-local-agents build:ui`, `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(local-agents): scaffold the plugin and its session daemon`.

### Task 4: Drivers for Claude Code, Codex and Antigravity

**Files:**
- Create: `plugins/local-agents/daemon/drivers/{claude.ts, codex.ts, agy.ts, detect.ts}`, `test/daemon/drivers/*.test.ts`, test fixtures: fake `claude` / `codex` / `agy` executables (small Node scripts speaking each protocol) under `test/fixtures/bin/`

**Interfaces:**
- Consumes: Task 3 `Driver`.
- Produces (verify every flag and message shape against the CLIs installed on the developer machine and their docs; record versions in the report):
  - `claude`: `claude --input-format stream-json --output-format stream-json --verbose [--model] [--permission-mode] [--resume <id>]` with `--permission-prompt-tool` pointing at a tiny stdio MCP the daemon serves that turns permission prompts into `external_request`s and waits for `answer`; effort through the model/thinking option Claude exposes.
  - `codex`: `codex app-server` JSON-RPC: new thread / resume thread, user turn with model, effort, approval policy and sandbox mapped from the mode, approval requests → `external_request`, item deltas → `streamExternalText`.
  - `agy`: `agy acp` ACP client: `initialize`, `session/new` / `session/load`, `session/prompt`, `session/update` → messages / activity / deltas, `session/request_permission` → `external_request`, `session/cancel` for interrupt.
  - `usage(kind)`: the CLI's own usage limits, normalized to `{ windows: { id: string; label: string; usedPercent: number; resetsAt: string | null }[]; plan?: string; account?: string } | { unsupported: true; reason: string }` — `agy`: `agy -p "/usage"` (allow at least 20 s; it takes 4–8 s); `codex`: the app-server's rate-limit / account response; `claude`: verify what the installed CLI exposes for weekly / 5-hour limits; never invent numbers, report `unsupported` otherwise. Test with the fake executables.
  - `detect`: `which`-style lookup on the login `PATH`, `--version`, a cheap logged-in probe where the CLI offers one (else `loggedIn: null`), and each kind's models / efforts / modes (static lists per CLI version where the CLI cannot be queried; modes map to the CLI's permission modes incl. yolo / bypass).

- [ ] **Step 1: Failing tests** per driver against its fake executable: start → message + turn end; permission request → `external_request` and `answer` resumes; interrupt cancels then sends; resume by session id; binary missing → detect `installed: false`; not logged in → failed turn with the CLI's message.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/local-agents/test/daemon/drivers` → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests → PASS; then a manual smoke with the real CLIs on the developer Mac (record what was run and seen; skip any CLI not installed).
- [ ] **Step 5: Commit** `feat(local-agents): drive Claude Code, Codex and Antigravity`.

### Task 5: The conversation target provider and its data

**Files:**
- Create: `plugins/local-agents/src/target.ts`, `src/mirror.ts`, `src/store.ts`, `migrations/0001_local_agents.sql`, `test/target.test.ts`, `test/kernel.test.ts` (`startTestKernel` like `plugins/collab/test/helpers.ts`)

**Interfaces:**
- Consumes: Tasks 3–4 daemon protocol; SDK `ConversationTarget`, `ctx.deviceAccess.personalDevices / ensureHostService / hostRequest / onServiceEvent`, `ctx.conversations.appendExternal / setExternalState / streamExternalText`.
- Produces:
  - Table `plugin_local_agents.added_agents (org_id, account_id, device_id, kind, defaults jsonb, created_at, PRIMARY KEY (org_id, account_id, device_id, kind))`.
  - `targets()`: one target per added kind (`claude`, `codex`, `agy`; labels Claude Code / Codex / Antigravity), devices = the person's personal devices where it is added, options from the daemon's `detect` (cached per device for 60 s in a plugin table row with an expiry, never in memory), `ready` from detect (`false` with a reason when not installed / not logged in / consent missing, `null` when the device is offline).
  - `start/send/answer/stop/deleted`: `ensureHostService({ person, deviceId }, spec)` then `hostRequest`; a `host_consent_missing` refusal appends `external_turn` failed with the kernel's message; offline → failed turn "The device is offline."
  - `onServiceEvent("agents", …)`: parse the frame body, check the conversation belongs to this org's target (`conversationId` known to `ctx.conversations` for this extension), and mirror: events → `appendExternal`, state → `setExternalState`, delta → `streamExternalText`.
- [ ] **Step 1: Failing tests**: unit (fake ctx): targets list added kinds with detect options and readiness; start ensures the host service with the call's person handle and device; consent missing → failed turn; service events mirrored in order; an event for an unknown conversation is dropped with a log. Kernel (`startTestKernel` + fake dial-in machine from `@capybara-hq/testing` with `fakeHostServiceHandler`): first message to the target → daemon `start` → mirrored assistant message visible in the conversation.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/local-agents/test/target.test.ts plugins/local-agents/test/kernel.test.ts` → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests, `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(local-agents): provide local agents as conversation targets`.

### Task 6: The local agents page

Gate: before dispatching, the controller shows the maintainer text mockups (device list with
detected agents, add / remove with validation messages, defaults, usage windows with reset times,
readiness steps incl. the `capybara-device services allow
local-agents.agents` command) at expanded, medium and compact widths, built from plugin-client
design re-exports, and records the pick.

**Files:**
- Create: `plugins/local-agents/src/client.tsx`, `src/page.ts` (query / action handlers), `test/page.test.ts`
- Modify: `src/index.ts` (ui contribution `{ id: "agents", slot: "org.page", kind: "component", frame: "page", nav: "primary" }`)

**Interfaces:**
- Consumes: Task 5 store and detect; `UiOrgQueryArgs.person` / `UiOrgActionArgs.person`.
- Produces: queries `devices` (personal devices with detect results and readiness steps) and `usage` (per device and added agent, cached in a plugin table row; a page load refreshes in the background only when the cache is older than 10 minutes; the `refreshUsage` action always refreshes), and actions `add`, `remove`, `setDefaults` (validated against detect), all scoped to the acting person.
  - `add` runs `detect` first: not installed / not logged in / below the minimum version / device offline → refused with the fix (install command, `claude` login, upgrade hint, reconnect); consent missing (`capybara-device services allow local-agents.agents`) or a platform/org outside-sandbox cap → added as `pending` with the step; `targets()` reports pending agents `ready: false` with that step and they turn ready when detect succeeds.

- [ ] **Step 1: Failing tests** (`test/page.test.ts` with the plugin-client testing host): lists devices and detected agents; add refused for not installed / not logged in / too old / offline with the fix text; add as pending when consent is missing; usage windows shown, cached and refreshed; add / remove / set defaults; a consent-missing device shows the allow command; platform scope refused.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/local-agents/test/page.test.ts` → FAIL.
- [ ] **Step 3: Implement** with design re-exports only.
- [ ] **Step 4: Run** the tests, `pnpm check` (incl. icons, i18n) → PASS.
- [ ] **Step 5: Commit** `feat(local-agents): manage local agents on a plugin page`.

## Waves

- Wave 1: Task 1 (after the core release; the controller supplies versions).
- Wave 2: Task 2 and Task 3 (disjoint: device-local vs new plugin). Task 2 reviewed alone (device trust path).
- Wave 3: Task 4 (process spawning of local CLIs: reviewed alone).
- Wave 4: Task 5 (reviewed alone: cross-tenant event routing).
- Wave 5: mockup gate, then Task 6.
- Then: an end-to-end smoke on the developer Mac before the PR — a throwaway test kernel, a real
  `capybara-device` from the core prerelease and the real CLIs (controller-run, reported to the
  maintainer). The maintainer's local dev stack and prod are not upgraded (acceptance waits for
  all five plans).
