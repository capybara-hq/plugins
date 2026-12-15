# Local agents: generic ACP driver, Antigravity migration, Copilot, Qwen and Kimi (plugins plan)

> **For agentic workers:** Use superpowers:executing-plans (or core's ai-native-delivery skill) to
> implement this plan task by task. Steps use checkbox syntax.

**Goal:** Replace `daemon/drivers/agy.ts` with one generic ACP driver configured by per-tool
descriptors, and add GitHub Copilot CLI, Qwen Code and Kimi Code as local agents.

**Architecture:** `AcpDriver extends BaseDriver` owns the protocol; `daemon/agents/<kind>.ts`
descriptors hold per-tool data; detection becomes a generic pipeline over descriptors. The C2
contract in `sessions.ts`, `trees.ts`, `base.ts` and `process.ts` is inherited unchanged.

**Tech Stack:** TypeScript, Node child processes, JSON-RPC over stdio (ACP v1), Vitest.

**Spec:** core `docs/superpowers/specs/2026-12-14-local-agents-acp-driver-design.md`
([on GitHub after merge](https://github.com/capybara-hq/core/blob/main/docs/superpowers/specs/2026-12-14-local-agents-acp-driver-design.md)),
Parts 2 and 3, under review in capybara-hq/core#2011. The core plan of the same date owns the SDK
table (T1).

## Prerequisites

- PR #523 (`feat/1556-p3-provider-train`) merged: this plan edits its versions of
  `daemon/drivers/{agy,base,detect,process,registry}.ts`, `daemon/protocol.ts`, `sessions.ts`.
- Core T1 released as an SDK RC with `copilot`, `qwen`, `kimi`, tiers and `localAgentSpecs()`.

## Global constraints

- One worktree per task (`pnpm wt:new <branch>`). Tests first, see them fail, then implement.
  `pnpm exec vitest run plugins/local-agents/test/<path>` from the repo root.
- Fake ACP agents are Node scripts under `plugins/local-agents/test/fixtures/bin/` (extend
  `common.mjs`; keep the existing `agy.mjs` style). No test runs a real vendor CLI.
- Never run bare `kimi` anywhere, including tests and scripts.
- No retries of prompts, no `authenticate` calls, no writes of tool configuration.
- Changeset on `@capybara-hq/plugin-local-agents` in the task that changes daemon files
  (each release needs fresh owner consent per device: say so in the changeset).

## Review focus

1. Permission option mapping: only offered ids are answered, scope is preserved, persistent and
   mode-changing options never reach the person, nothing answers on its own (P2).
2. Effective authority: a session that reports a stronger mode than admitted never receives a
   prompt; an unrequested upward mode change stops the tree (P2).
3. Legacy Kimi is never executed (P6).
4. Descriptors map exactly the SDK table; the daemon refuses kinds or modes the SDK lacks (P3).
5. Replay isolation and no new session after a failed resume (P2).
6. Every launch states the admitted mode explicitly (argv flag or session setting, never a tool
   default), and agent-initiated launches fail closed above `testedUpTo` or with an unknown
   version (P2, P3).
7. The daemon refuses an admission whose `modeDigest` differs from the digest of the mapping it
   would apply (P3). Expiry stops a tree waiting on an owner request (P2).

## Tasks and waves

| Wave | Task | Trust boundary | Depends on |
| --- | --- | --- | --- |
| 1 | P1 Descriptor type and detection pipeline | no | prerequisites |
| 1 | P2 `AcpDriver` protocol core | **yes**: review alone on the most capable model | prerequisites |
| 2 | P3 Registry, SDK table check, Antigravity migration | **yes** (table equality) | P1, P2 |
| 3 | P4 Copilot descriptor | no | P3 |
| 3 | P5 Qwen descriptor | no | P3 |
| 3 | P6 Kimi descriptor and legacy guard | **yes**: review alone | P3 |
| 4 | P7 Target, page and copy | no | P4–P6 |
| 4 | P9 Login evidence for Claude Code and Codex | no | P1 |
| 5 | P8 Real-machine checklist, versions, README | maintainer machine | P7 |

P4–P6 touch disjoint files (`daemon/agents/<kind>.ts`, their fixtures and tests) and run in
parallel. P1 and P2 run in parallel (P1: `detect.ts`, `agents/types.ts`; P2: `drivers/acp.ts`).

### P1. Descriptor type and detection pipeline

Files: create `daemon/agents/types.ts`; modify `daemon/drivers/detect.ts`,
`daemon/drivers/process.ts` (version helpers only), `daemon/protocol.ts` (`AgentDetection`);
tests `test/daemon/drivers/detect.test.ts`.

- [ ] Tests first, with fake binaries on a temporary PATH:
  - missing binary → `installed: false`, install hint;
  - `--version` parsed by a descriptor parser; `legacy` result → not offered, reason set;
  - older than `minVersion` → `outdated`, not offered; newer than `testedUpTo` → offered with the
    "newer than tested" reason;
  - login probe tri-state: exit codes mapped by the descriptor; timeout, signal and unexpected
    output → `null`; descriptor `login: null` → always `null`;
  - `preExecIdentity` returning `legacy` → the fake binary is never executed (the fake writes a
    marker file when run; assert it is absent);
  - ACP probe: spawns in an empty daemon-owned directory, sends only `initialize`, records
    protocol version, `agentInfo.name` and capabilities; protocol ≠ 1 or name mismatch → not
    offered; never sends `session/new`; killed after its time limit;
  - probe cache: keyed by realpath, size, mtime, arguments, host and account configuration (HOME,
    OS user, in-memory hash of the descriptor's account variables; a test asserts no variable
    value is stored); a change in any part misses; a failed or timed-out probe is retried after
    at most 60 s; a cached success is never used in place of the launch's own `initialize`.
- [ ] Implement `AcpDescriptor` exactly as the spec's Descriptor section, plus `LoginProbe`
  (`{ args, exit: Record<number, boolean> }`), `ModelSource`, `UsageSource`, `OptionRules`,
  `ErrorRules`. Generic `detectAcpAgent(descriptor, env)` following the spec's Detection steps 1–7.
  The dedicated Claude and Codex detection stays as is. Add `testedUpTo` and the legacy/identity
  reasons to `AgentDetection`.

### P2. `AcpDriver` protocol core (trust boundary)

Files: create `daemon/drivers/acp.ts`, `test/daemon/drivers/acp.test.ts`,
`test/fixtures/bin/acp.mjs` (a scriptable fake ACP agent: mode reporting, permission requests with
given options, load replay, resume, errors, delayed cancel, self mode changes).

- [ ] Tests first; each item is one test against the fake agent with a test descriptor:
  - handshake: sends `protocolVersion: 1` and no fs, terminal or elicitation capability; a reply
    with another version fails the launch; `agentName` mismatch fails the launch; the driver never
    sends `authenticate`;
  - new session persists `sessionId`, version and cwd before the first prompt;
  - resume preferred over load; load replay never reaches the sink; a permission request during
    load is answered `cancelled`; unknown session → launch fails, no `session/new` sent;
  - stored cwd differs from admitted cwd → launch fails;
  - settings: `configOptions` by category first, legacy `set_model`/`set_mode` only without them;
    an unlisted value fails with the offered values;
  - effective authority: session reports a stronger mode after resume → driver sets the admitted
    one; still stronger → launch fails, no prompt sent; unrequested `current_mode_update` to a
    higher tier or to an unknown native mode → tree stopped with "the agent changed its own permission mode"; to a known lower tier →
    admitted mode restored before the next prompt;
  - full-tier tree receiving a tool permission request → mirrored as a request plus the activity
    note; nothing answered;
  - options: ids `o1…oN` map back to the exact `optionId`; `allow_always` kept as
    `allow-session` only when the descriptor lists that raw `optionId` as session-scoped for a
    version range containing the running version; the same option with another id, another
    version, or only a matching `kind` is dropped; mode-changing
    and unknown options dropped; question options → `choice`; nothing allow or deny left →
    `cancelled` plus activity;
  - cancel: `session/cancel` sent, open requests answered `cancelled` and closed; no turn end
    within the wait → `BaseDriver` kills the group;
  - `stopReason` mapping; `-32000` → not-logged-in error with the descriptor's steps; a failed
    prompt is never resent; unknown agent requests get `-32601`;
  - launch goes through `spawnAgent(..., record)` (gate), `claimLaunch` once; a second launch on
    the same driver throws "A fresh tree admission is required.";
  - explicit mode: for a descriptor with `sessionMode`, the mode is set after `session/new`,
    `resume` and `load` even when the fake reports it as current already;
  - untested version: with the installed version above `testedUpTo`, an agent-role launch,
    relaunch and resume are refused before spawn with the spec's message; a person launch
    proceeds; replacing the binary (new mtime) re-reads the version before the next launch;
  - unknown version (R2): `--version` failing, timing out, or printing nothing parseable, and a
    replaced binary whose re-read fails, each refuse an agent-role launch with "version could not
    be checked"; a person launch proceeds with the warning;
  - mode resolution only goes down: an explicitly requested mode missing from the session's
    `availableModes` fails the launch (no substitute); an implicit default never picks a mode
    of a higher tier than the one requested or granted;
  - explicit no-login evidence: `-32000` / `auth_required` during `initialize`, `session/new`,
    `resume` or `load`, a descriptor "not logged in" pattern, or a reliable probe that reported
    logged out each fail the launch before any prompt with the login steps; unknown login starts;
  - error classes: not logged in, gateway or network, and quota exhausted produce distinct
    messages; only the first changes `loggedIn`;
  - deadline with a pending request (R4): a turn waiting on a permission request when the
    admitted deadline passes ends with the tree stopped, the request answered `cancelled` to the
    tool and closed as `expired`, no allow sent, and the deadline not extended by the wait
- [ ] Implement by moving the protocol parts of `agy.ts` (peer setup, update handling, request
  mapping) into `AcpDriver` and generalizing them per the spec's Part 2. Remove `stripEnv`
  variables from the agent environment at spawn. stderr tail at most 1 KiB, last line only.

### P3. Registry, SDK table check and Antigravity migration (trust boundary: table equality)

Files: create `daemon/agents/agy.ts`; modify `daemon/drivers/registry.ts`, `daemon/drivers/base.ts`
(`AGENT_LABELS`, `AGENT_BINARIES` derive from descriptors), `daemon/protocol.ts` (`AGENT_KINDS`),
`daemon/drivers/detect.ts`; delete `daemon/drivers/agy.ts`; port
`test/daemon/drivers/agy.test.ts` to descriptor tests; create `test/daemon/drivers/modes.test.ts`.

- [ ] Tests first: `modes.test.ts` asserts, for every ACP descriptor and the Claude and Codex mode
  lists, that the mode ids equal `localAgentSpecs()` ids for that kind, and that every SDK kind has
  a driver; the registry refuses a kind or mode the SDK lacks. Ported agy tests: `agy login
  --status` mapping (0 → true, 1 → false, other → null), `yolo` adds
  `--dangerously-skip-permissions`, minimum 1.5.30, `agy usage --json` parsing (fixture output
  from the real-machine run in P8; until then the parser returns `unsupported` on unknown shapes).
  A table-driven `launch-modes.test.ts` asserts, for every ACP kind and every SDK mode, the exact
  argv and the session settings of a launch against the fake agent, taken from the SDK table's
  `native` mapping (descriptors no longer carry modes). Mode digest (R1): an admission whose
  `modeDigest` matches `localAgentModeDigest` launches; one computed from an older mapping (change
  one `launchArgs` element or the `sessionMode` in the test's copy) is refused before spawn with
  "this mode changed since it was granted", for each ACP kind and for Claude and Codex.
- [ ] Implement the agy descriptor (spec Part 3) and switch the registry to `AcpDriver` for ACP
  kinds. Delete `agy.ts` and its old `-p /usage` parser.

### P4. Copilot descriptor

Files: create `daemon/agents/copilot.ts`, `test/daemon/drivers/copilot.test.ts`.

- [ ] Tests first: version line `GitHub Copilot CLI 1.0.60` parsed; floor 1.0.60; launch args
  `--acp --stdio`, plus `--allow-all` only for `allow-all`; `COPILOT_ALLOW_ALL` removed from the
  environment for every mode; session mode `agent` for `default` and `allow-all`, `plan` for
  `plan`; `autopilot` never selected; login always `null`; enterprise-policy text recognized as a
  policy refusal (pattern from P8 evidence, placeholder test until then).
- [ ] Implement per spec Part 3.

### P5. Qwen descriptor

Files: create `daemon/agents/qwen.ts`, `test/daemon/drivers/qwen.test.ts`.

- [ ] Tests first: every mode launches with `--approval-mode <mode>`, `default` included; never
  `--experimental-acp`;
  options `proceed_always`, `proceed_always_project`, `proceed_always_user` and
  `proceed_once_and_switch_to_default` dropped; `proceed_once` → allow, `cancel` → deny;
  `authRequired` → not logged in; floor 0.6.1; login `null`.
- [ ] Implement per spec Part 3.

### P6. Kimi descriptor and legacy guard (trust boundary)

Files: create `daemon/agents/kimi.ts`, `test/daemon/drivers/kimi.test.ts`, fixtures
`test/fixtures/bin/kimi-legacy` (a Python-shebang script that writes a marker if executed) and a
Node fake for the new implementation.

- [ ] Tests first:
  - `preExecIdentity` reads at most 256 bytes and returns `legacy` for a Python shebang and for
    paths inside `uv`/`pipx` tool directories; the legacy fixture's marker never appears after
    detection, after a target refresh and after an attempted launch;
  - `kimi, version 1.52.0` → `legacy`; bare semver below 2.9.0 → outdated; ≥ 2.9.0 accepted;
  - `KIMI_CODE_NO_AUTO_UPDATE=1` is in the environment of every Kimi launch and probe;
  - `agentInfo.name` other than `Kimi Code CLI` → not offered and launch refused;
  - modes: `yolo` maps to SDK tier `auto`, `auto` to `full` (via `localAgentModePolicy`);
  - options: `approve_once` → allow; `approve_always` dropped until P8 verifies it is session-scoped, then `allow-session` (Q2);
    plan options that leave plan mode dropped; question options → `choice`;
  - `-32000` → not logged in with `kimi login`; the driver never runs `kimi` without arguments.
- [ ] Implement per spec Part 3.

### P7. Target, page and copy

Files: `src/target.ts`, `src/page.ts`, `src/client/copy.ts`, `src/client/page.tsx`,
`test/target.test.ts`, `test/page.test.ts`, `test/client.test.ts`.

- [ ] Tests first: `AGENT_TARGETS` lists the six kinds; mode options carry labels from the plugin
  copy and `launch` from `localAgentModePolicy`; outdated, legacy, identity-mismatch and unknown-
  login states produce the spec's behaviors (not offered / unavailable with steps / startable with
  the unknown note); the "may need your confirmation" note appears for every mode below `full`
  in capability text and mode options, tier `auto` modes add "The vendor decides which actions
  count as risky; that can change without a tool update." (zh and en), and the Copilot policy
  note on Copilot; every place the plugin shows a
  mode id (mode options, page, capability cards, activity and request text the driver writes)
  shows its tier label next to it (Kimi `yolo` → Auto / 自动, agy `yolo` → Full access /
  完全访问); "newer than tested: agents blocked" appears for such versions.
- [ ] Implement. zh and en copy for every new string (zh uses 智能体, never the Latin word agent).
  Layout stays as is; the interaction design pass may move things later.

### P9. Login evidence for Claude Code and Codex

Files: `daemon/drivers/{claude,codex,detect}.ts`, `test/daemon/drivers/{claude,codex,detect}.test.ts`.

- [ ] Tests first: Claude Code reporting `tokenSource: "none"` with no API key source in the login
  environment (`ANTHROPIC_API_KEY`, configured key helper) → `loggedIn: false` and a launch fails
  before the first prompt with the login steps; Codex `account/read` reporting no account → the
  same; any other or missing answer → `null` and the launch proceeds. No credential file is read.
- [ ] Implement from the tools' own answers (`initialize` of Claude's control channel, Codex
  app-server `account/read`), as the spec's "explicit evidence of no login" rule says.

### P8. Real-machine checklist, versions and README (maintainer machine)

- [ ] On the maintainer's Mac (setup steps in the spec), run the spec's Real-machine checklist for
  agy, Copilot, Qwen and Kimi with a dev daemon in a scratch directory and a separate HOME where
  the tool allows it. Record versions, option ids, kinds, names, mode prompts and error texts,
  including signed-out evidence, gateway and quota errors.
- [ ] Verify the tier of every non-`full` mode one by one, Claude Code and Codex included (Codex
  `default` = workspace-write with on-request approvals may be `auto`, not `edits`). This evidence
  gates core T1; a different tier goes back to T1 as a table edit. This step needs only the
  installed CLIs and a terminal, not P1–P7: run it first, before core T1 merges.
- [ ] Set each descriptor's `minVersion` and `testedUpTo`; mark verified session-scoped options;
  fill the error patterns; replace placeholder fixtures with recorded shapes (no credentials).
  Any tier that differs from the SDK table stops here and goes back to core T1 as a table change.
- [ ] README: supported tools and versions, install and login steps, "may need your confirmation" below full access, legacy Kimi.
- [ ] Changeset; plugin PR description lists the evidence per mode (spec: Adding a kind or a mode).
