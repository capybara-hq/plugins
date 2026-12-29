# @capybara-hq/plugin-local-agents

Coding agents installed on the person's own computer as
conversation targets: the person picks one on the new conversation page and chats with it from
the web or the mobile app, while it runs on their computer with their own login (local agents spec,
`docs/superpowers/specs/2026-12-01-local-agents-design.md` in capybara-hq/core, Part 4).

## What it does

- **A host service on the device.** The extension declares the host device service `agents`
  (`ui/service/daemon.mjs`, built from `daemon/`). capybara-device runs it on the person's
  machine, outside the device sandbox, as the machine user, with the user's login environment.
  The daemon keeps one session per conversation and drives the agent's own CLI: `claude`
  (stream-json, permission prompts over stdio), `codex app-server` and `agy acp`.
- **Conversation targets** (`conversation-target@1`). A detected, visible tool on a running device is
  listed on the new conversation page with the models, efforts and permission modes the agent
  reports. Start, send, answer, stop and delete go to the device's daemon, with the kernel's
  person handle for the conversation's device.
- **The mirror.** The daemon reports completed messages, tool activity, permission requests and
  turn ends as service events. The plugin mirrors them into the external conversation. Partial
  text is coalesced (at most one live frame every 300 ms per message, 6 a second for the whole
  daemon) and sent only while nothing durable waits. The mirror awaits each
  `ctx.conversations.streamExternalText` call to preserve draft order. If the call fails, the
  mirror logs a warning without the draft or error details and drops that draft without retrying.
  Drafts never advance the durable cursor. The final message arrives separately.
- **Permission requests go to the person.** A request the agent raises becomes a card in the
  conversation and an inbox item. The person's answer goes back to the agent. The plugin never
  decides one itself. A request nobody can answer any more is closed
  with an `external_request_closed` event. Its reason records cancellation (`cancelled`),
  interruption by a new message (`superseded`), service restart (`restarted`), session stop
  (`stopped`) or a turn ending without an answer (`turn_ended`). The kernel resolves the inbox
  item and refuses later answers. When filtering a Kimi mode change leaves no usable options,
  the daemon cancels the request and sends a `mode_change_required` notice for the viewer.
- **The Local agents page** (本地智能体). Each personal device lists its detected tools in a
  stable order. Start a chat directly or open details to see the installation, sign-in guidance,
  version checks, usage windows, defaults and visibility.

### Discovery and defaults

Use **Set up local agents** on the chosen device to start its service. Review any service
file request on device details. The service reports inventory on startup. Use **Rescan**
after an installation or sign-in change. Reading the list and refreshing quota do not
start a service or rescan tools.

New chats use the safe personal permission mode and the tool's own model and effort unless
the owner saves overrides. Preferences belong to the organization, account, device and
tool. Hiding a tool removes it from the new chat picker and keeps its settings and history.
Choose **Show** to restore it. The plugin ignores unavailable model choices at launch.

The list shows the tightest eligible quota window. Open details for all windows, account
information and reset times. Readings are current for ten minutes, then shown as historical
for up to thirty minutes from collection. Reset windows disappear. Usage refreshes in the
background on eligible running devices. **Refresh usage** in details requests fresh readings
for that device.

Future `peer_start` support must explicitly read those preferences and revalidate the selected
model, effort and mode for the requested tool, version and initiator. Reject missing or
incompatible choices that would widen access. Never fall back to a higher permission tier.
The page does not start peers.

## Requirements

- **A protocol 10 capybara-device on macOS or Linux** connected through `device-local`, with host
  services enabled by the owner in device settings.
- **A system launch helper.** The daemon uses `/usr/bin/perl` with its POSIX module.
  On Linux only, if Perl is absent, it can use `/usr/bin/python3` in isolated mode.
  It never searches the login `PATH` for a helper. If neither supported helper is available
  the daemon refuses to launch the agent.
- **The agents' CLIs on the login `PATH`, installed and logged in by the person:**

  | Agent | Binary | Oldest supported | Driven through |
  |---|---|---|---|
  | Claude Code | `claude` | 2.1 | `claude --print` with stream-json input and output |
  | Codex | `codex` | 0.171 | `codex app-server` |
  | Antigravity | [Antigravity gradient by LobeHub](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/antigravity-color.svg) | 1.5 | `agy acp` |

  Checked live with Claude Code 2.1.325, Codex 0.171.0-alpha.13.2 and Antigravity 1.5.20.

## Trust model

- **The agents run as the person.** They run with the machine user's rights and their own
  logins, outside any Capybara sandbox. What an agent may do is decided by **its own permission
  mode**. When a person omits the mode, the daemon selects Claude Code `manual`, Codex
  `read-only` or Antigravity `default`. Available modes are:
  - Claude Code: `manual`, `acceptEdits`, `auto`, `plan`, `bypassPermissions`;
  - Codex: `default`, `untrusted`, `read-only`, `full-access`;
  - Antigravity: `default`, `accept-edits`, `auto`, `plan`, `yolo`.

  The last mode of each agent skips prompts and requires an explicit owner decision for a
  human launch. Switching modes stops the local session and starts it again in the new mode.
- **Agent-initiated work** always needs a live delegation, even in a safer mode. The daemon
  checks the kernel admission at arrival and again at dispatch. An agent cannot use a tree
  launched by a person. Only the owner can answer a pending request for the exact tree,
  turn, request and option. An instant messaging card can only deny.
- **Every launch** needs a fresh tree ID, including after restart. The daemon checks
  each admitted launch, turn and answer against the active device connection before dispatch.
  A disconnect leaves running work intact and invalidates queued requests from that connection.
  A stop cancels queued work and leaves a durable terminal record.
- **Free mode** starts in `~/.capybara/workspace/<deviceId>`. Project directories must
  be canonical and within the selected root. The root chooses the starting directory and
  provides no sandbox.
- **The daemon's socket** is created with owner-only permissions. Other processes of that
  user may still be able to connect. Whether Codex or Antigravity can connect from safe modes
  depends on the CLI's operating system sandbox policy. File permissions alone cannot isolate
  processes running as the same user. Even in a safe mode, an approved command with socket
  access could forge an admission. The design treats code running
  as the machine user as trusted within that boundary.
- **Service containment.** The reviewed host service must keep its entire process tree
  within the supervisor's isolation boundary. It must never reparent work or create a
  detached session to escape supervision. Linux can use a per-service cgroup or process
  tracking. On macOS, the supervisor relies on recorded process trees, verified PIDs and
  birth times, and exact stop receipts. User commands that independently background work
  before it can be tracked may leave survivors on macOS. A verified reboot of the original
  machine provides the strongest evidence that those processes are gone.
- **Process lifetime.** Probes stay in the daemon's process group. Each session CLI has a
  private process group in the service session. A fixed shell script waits on a dedicated
  pipe until the daemon records the group leader's PID, birth time and process group ID.
  It then executes the absolute CLI path with the original argument vector.
  A watcher in that group stops it when its pipe to the daemon closes, even on a
  hard crash. Restart also reconciles recorded survivors. A process that creates its own session
  before sampling may evade tracking. Unconfirmed stops are retried without acknowledging success.
- **Placement.** Only the supervisor selects the placement. Each placement admits at most
  4096 distinct tree IDs including unknown stops. Once sealed it accepts cleanup and controls
  for existing work. Rotation fences old trees and retains cleanup records for unconfirmed
  exits. Those block recovery of the affected conversation until cleanup succeeds. When all
  4096 cleanup slots are occupied, rotation waits for capacity and retries automatically.
  A quarantined tree journal may belong to any conversation. All new launches pause until
  the unidentified record is reconciled, including across service restarts and replacements.
- **Durable stop receipts.** The daemon durably fences the queue and confirms the
  recorded process tree and group have exited. Before echoing a confirmed `stopTree`,
  including a tree known never to have started, the daemon writes
  `<CAPYBARA_SERVICE_STATE>/.cap-tree-stops/<sha256(placementId)>/<sha256(treeId)>`.
  Each hash is lowercase hexadecimal over the UTF-8 ID. Directories have mode `0700` and
  files have mode `0600`. The file contains compact UTF-8 JSON in the exact key order
  `{"service":…,"placementId":…,"treeId":…}`, without a trailing newline. The daemon flushes
  a temporary file, renames it and syncs the directory before replying. A failed write
  withholds the acknowledgement. The device can verify the receipt while host services are
  disabled. Only the device removes receipts after confirmed placement retirement. The daemon
  never uses receipts for admission or recovery.
- **The daemon reads no credentials.** It never reads `~/.claude`, `~/.codex` or Antigravity's
  files. It runs the binaries found on the login `PATH` (absolute entries only) and hides Capybara's own `CAPYBARA_*` variables from the agents. The usage report may
  include the login email the agent itself reports. It is shown only on the person's own page.

## What the daemon keeps on the device

The service's state directory (under the device's directory, named by capybara-device) holds:

- `sessions/<conversation>/meta.json`: the agent kind, working directory, options and the agent's
  own session id. A later message resumes the session after a restart.
- `.capybara-dispatch-generation`: the device's connection marker, removed on disconnect.
- `trees/<hash>.json`: each tree's placement and recorded process IDs with start times.
  Terminal records survive conversation deletion to reject delayed launches. Startup reconciles
  recorded processes before serving requests.
- `sessions/<conversation>/events.jsonl`: the conversation's events as mirrored (the transcript).
- `outbox.jsonl` (plus `.cursor` and `.epoch`): events not yet taken by the device, kept across
  restarts and capped at 10,000.

On upgrade from protocol 8, recovery expires pending requests and reports an interrupted
turn without starting the CLI. An old session has no owner binding and cannot be resumed.
Start a new conversation with a fresh admission. The daemon ignores old signatures and
`start.intent` files. It drops unbound permission requests from the outgoing queue because
a new tree and turn cannot be inferred safely. Other queued events retain their epoch and
IDs. The device owns legacy host process records and verifies retirement independently.

Deleting a conversation requests removal of its session directory on the device. If the device
is offline, only a retry of that conversation’s deletion can deliver the request. The removal
can remain pending after the kernel exhausts its retries.

## Layout and commands

- `daemon/`: the session daemon (`main.ts`, `sessions.ts`, `events.ts`) and the drivers
  (`drivers/`), plus `fake-driver.ts`, a scripted agent for tests.
- `src/`: the extension. `target.ts` holds the conversation target, `mirror.ts` the device events,
  `refresh.ts` the background probes, `page.ts` with `client/` the plugin page,
  and `store.ts` the plugin's tables (`migrations/`).
- `pnpm --filter @capybara-hq/plugin-local-agents build:ui` writes `ui/service/daemon.mjs`, which
  the repository's `pnpm build:ui` runs before pack. Tests: `pnpm exec vitest run
  plugins/local-agents` from the repository root. The kernel test needs Docker. The driver tests
  use fake CLIs (`test/fixtures/bin`), never the real ones.

## Logos

These trademarks and their artwork belong to their respective owners. We use the marks only
to identify tools. No affiliation, sponsorship or endorsement is implied. We will withdraw a
mark on objection from its owner. The plugin's Apache-2.0 license does not grant trademark
rights.

See [TRADEMARKS.md](./TRADEMARKS.md) for the individual files and usage terms.
The DeepSeek icon is reserved for a future driver. Its presence does not enable a target.

| Tool | Mark and source | Owner |
| --- | --- | --- |
| Codex | [Codex color icon by LobeHub](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/codex-color.svg) | OpenAI |
| Antigravity | [Antigravity icon](https://antigravity.google/press) | Google LLC |
| GitHub Copilot | [Copilot robot by LobeHub](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/githubcopilot.svg) | GitHub, Inc. |
| Claude Code | [Claude icon](https://www.anthropic.com/press-kit) | Anthropic, PBC |
| Qwen Code | [Classic purple Qwen by LobeHub](https://github.com/lobehub/lobe-icons/blob/9a9e08440e63dceb699a86fd0334f2fc4f0e998b/packages/static-svg/icons/qwen-color.svg) | Alibaba Cloud |
| Kimi Code | [Kimi logomark](https://www.kimi.com/en/resources/kimi-brand) | Moonshot AI |
| DeepSeek Harness | [DeepSeek whale](https://avatars.githubusercontent.com/u/148330874?v=4) | DeepSeek |
