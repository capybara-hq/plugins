# @capybara-hq/plugin-local-agents

Coding agents installed on the person's own computer (Claude Code, Codex, Antigravity) as
conversation targets: the person picks one on the new conversation page and chats with it from
the web or the mobile app, while it runs on their Mac with their own login (local agents spec,
`docs/superpowers/specs/2026-12-01-local-agents-design.md` in capybara-hq/core, Part 4).

## What it does

- **A host service on the device.** The extension declares the host device service `agents`
  (`ui/service/daemon.mjs`, built from `daemon/`). capybara-device runs it on the person's
  machine, outside the device sandbox, as the machine user, with the user's login environment.
  The daemon keeps one session per conversation and drives the agent's own CLI: `claude`
  (stream-json, permission prompts over stdio), `codex app-server` and `agy acp`.
- **Conversation targets** (`conversation-target@1`). An agent the person added on a device is
  listed on the new conversation page with the models, efforts and permission modes the agent
  reports. Start, send, answer, stop and delete go to the device's daemon, with the kernel's
  person handle for the conversation's device.
- **The mirror.** The daemon reports completed messages, tool activity, permission requests and
  turn ends as service events. The plugin mirrors them into the external conversation. Partial
  text is coalesced (at most one live frame every 300 ms per message, 6 a second for the whole
  daemon) and sent only while nothing durable waits, so it never delays real events.
- **Permission requests go to the person.** A request the agent raises becomes a card in the
  conversation and an inbox item. The person's answer goes back to the agent. The plugin never
  decides one itself. A request nobody can answer any more is closed
  (`external_request_closed`): `cancelled` when the turn is stopped, `superseded` when a new
  message interrupts it, and `expired` when the turn ended without the answer or the service
  restarted. The kernel then resolves the inbox item and refuses later answers.
- **The Local agents page** (本地智能体). For each personal device, the person sees what is
  installed, adds agents (the add is checked against what the device reports), sets their default
  model, effort and mode, and sees each agent's usage windows (weekly and 5-hour, with reset
  times). Opening a page uses the cached usage and refreshes it in the background when it is older
  than 10 minutes. The refresh button always refreshes.

## Requirements

- **capybara-device 0.1.0-rc.57 or later, on macOS**, connected to the deployment with
  `device-local`. Versions before 0.1.0-rc.56, and other systems, cannot run host services; the
  page says so. 0.1.0-rc.56 runs them, but it sends its stored events without a window and can
  wedge the device after a long outage, so use 0.1.0-rc.57 or later.
- **The owner's consent on the machine**, once per version of the service's files. The page shows
  the command:

  ```sh
  capybara-device services allow local-agents.agents -c <device id>
  ```

  `-c` names the connection. A machine with several connections needs it, and it is harmless with
  one. An upgrade of this plugin changes the files and asks again.
- **Running outside the sandbox allowed** for the device by the platform, the organization and the
  machine's owner (the host gate). Until it is, the agents stay pending and the page says who can
  allow it.
- **The agents' CLIs on the login `PATH`, installed and logged in by the person:**

  | Agent | Binary | Oldest supported | Driven through |
  |---|---|---|---|
  | Claude Code | `claude` | 2.1 | `claude --print` with stream-json input and output |
  | Codex | `codex` | 0.171 | `codex app-server` |
  | Antigravity | `agy` | 1.5 | `agy acp` |

  Checked live with Claude Code 2.1.325, Codex 0.171.0-alpha.13.2 and Antigravity 1.5.20.

## Trust model

- **The agents run as the person.** They run with the machine user's rights and their own
  logins, outside any Capybara sandbox. What an agent may do is decided by **its own permission
  mode**, chosen per conversation or as the agent's default:
  - Claude Code: `manual`, `acceptEdits`, `auto`, `plan`, `bypassPermissions`;
  - Codex: `default`, `untrusted`, `read-only`, `full-access`;
  - Antigravity: `default`, `accept-edits`, `auto`, `plan`, `yolo`.

  The last mode of each agent asks no permissions at all, and the page labels it that way.
  Capybara's command review and network rules do not apply to these agents.
- **Free mode** (a conversation with no project) runs the agent in the person's home directory.
- **Consent is to exact files.** The device starts the service only on the files its owner
  allowed. The kernel admits a start only for the person's own personal device, with the
  extension enabled and the host gate open.
- **The daemon's socket** is reachable by the machine user's own processes (mode 0600). A program
  the person runs, an agent's own commands included, could talk to it. That is within the spec's
  trust model: everything on the person's machine runs as the person.
- **Stopping kills the agent's process tree.** Every agent stays in the daemon's process group,
  so the device's group kill ends them with the daemon. The daemon also records each agent's
  descendants, so it can end what an exited agent or probe left behind. A process that leaves
  the group on purpose (`setsid`, a daemonizing tool) escapes these kills. The device cannot
  guarantee more (spec call 5).
- **The daemon reads no credentials.** It never reads `~/.claude`, `~/.codex` or Antigravity's
  files. It runs the binaries found on the login `PATH` (absolute entries only), never through a
  shell, and hides Capybara's own `CAPYBARA_*` variables from the agents. The usage report may
  include the login email the agent itself reports. It is shown only on the person's own page.

## What the daemon keeps on the device

The service's state directory (under the device's directory, named by capybara-device) holds:

- `sessions/<conversation>/meta.json`: the agent kind, working directory, options and the agent's
  own session id. A later message resumes the session after a restart.
- `sessions/<conversation>/events.jsonl`: the conversation's events as mirrored (the transcript).
- `outbox.jsonl` (plus `.cursor` and `.epoch`): events not yet taken by the device, kept across
  restarts and capped at 10,000.

Deleting the conversation removes its session directory. If the device is offline, the deletion
is retried, and it is delivered on the next contact with that device.

## Layout and commands

- `daemon/`: the session daemon (`main.ts`, `sessions.ts`, `events.ts`) and the drivers
  (`drivers/`), plus `fake-driver.ts`, a scripted agent for tests.
- `src/`: the extension. `target.ts` holds the conversation target, `mirror.ts` the device events,
  `refresh.ts` the background probes and owed deletions, `page.ts` with `client/` the plugin page,
  and `store.ts` the plugin's tables (`migrations/`).
- `pnpm --filter @capybara-hq/plugin-local-agents build:ui` writes `ui/service/daemon.mjs`, which
  the repository's `pnpm build:ui` runs before pack. Tests: `pnpm exec vitest run
  plugins/local-agents` from the repository root. The kernel test needs Docker. The driver tests
  use fake CLIs (`test/fixtures/bin`), never the real ones.
