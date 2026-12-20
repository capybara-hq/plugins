# Local agents management page: functional design

Status: functional spec for the visual design (Codex), 2026-12-21. Tracks capybara-hq/core#2410.
Mockup v1 (cards) was right in structure but thin in content. This spec fixes what the page
shows, what can be set, every state and where each value comes from. The visual treatment is
left to the visual design, within `@capybara-hq/design`.

## Scope and principles

- **The page is for management only.** Local sessions live in the normal sidebar, the
  new-conversation picker and the conversation view. The page never lists or runs conversations.
- **Content that is already elsewhere stays there.** Language, theme, keyboard shortcuts, push
  notifications and token usage across the org belong to Capybara's own settings. This page links
  to them; it does not copy them.
- **Nothing on the page widens authority on its own.** The kernel admits every launch. The page
  edits defaults and display state only. There are no free-form CLI arguments and no environment
  editing: an argument or variable could override the admitted permission mode, which would
  defeat the mode digest.
- Learned from HAPI and Orca (research note, 2026-12-21):
  - say why an agent is missing;
  - pick defaults from the device's live model list;
  - give the person one plain choice per permission mode;
  - show quota as windows with resets, and hide stale numbers;
  - show machine health.

## Information architecture

```
Local agents (org.page "agents")
├── Overview          cards: one per agent × device, plus "Found on this device" and Add
├── Agent detail      one agent on one device: status, defaults, quota, maintenance
└── Settings          plugin-wide: devices, detection, behaviour, (later) coordination
```

The settings entry is a settings button in the page header. On compact it moves into the
header's "More" menu, and Add becomes the floating + (as in mockup v1).

## Overview

### Device strip

Above the cards, one chip per device of the person's:

| Item | Meaning | Source |
|---|---|---|
| Name | The device name; an empty rename falls back to the hostname | `DeviceView.name` |
| Online / offline | Offline shows "last seen" | `DeviceView.online` (plus last seen: **new**, from the device record) |
| Service state | Running, starting (waiting for the owner on the machine), restarting, needs consent | `starting`, `restarting`, `step` |
| Health (phase 2) | Healthy, busy or high pressure, from CPU, RAM and load | **new**: device heartbeat |

A device that needs consent shows its single step ("Confirm on this computer") once at the device
level, never repeated on every card.

### Agent card (one per added agent × device)

The card answers three questions: can I use it, which defaults will it use, and how much quota is
left. Its content, in priority order:

1. **Identity.** Tool icon, tool name, `· device name`, version.
2. **Status.** Exactly one of the following:

   | Status | When | Card shows |
   |---|---|---|
   | Ready | Added, installed, version supported, not known to be logged out | Nothing extra |
   | Not signed in | A reliable login probe said no | The login command (copyable) |
   | Sign-in unknown | No reliable probe (agy, Copilot, Qwen, Kimi) | Subtle "sign-in checked at first use" |
   | Update needed | Version < minimum | Current and minimum version, the update command |
   | Untested version | Version > tested range, or unverified | A warning: "agents can't start it; you can" |
   | Not found | Added, but the executable is gone | The install step |
   | Device offline | The device is not connected | Last seen |
   | Checking | Detection is in flight | A spinner, with the old values kept |

3. **Defaults summary.** One line: the default model, the effort, and the default mode with its tier
   badge (read-only, ask, edits, auto, full). The tier comes from the kernel projection (#2414),
   never from the label.
4. **Quota (when available).** One meter per window (5 h, 7 d, plan or per-model), each with its
   percentage and reset countdown. On the card, show the tightest window only; the detail page
   shows all of them. Color states:
   - normal;
   - warning when ≤ 20 % is left;
   - critical when ≤ 5 % is left;
   - unavailable, shown as a muted dash, never a stale number.

   A tooltip or popover gives the absolute reset time.
5. **Primary action.** Start a conversation, which opens the new-conversation page with this agent
   and device preselected. Show it whenever the person can start the agent: Ready, Sign-in unknown
   and Untested version. For Not signed in, Update needed, Not found, Device offline and Checking,
   show that status's step instead. Never invent an install, login or logout command the driver
   does not provide; leave the item out.

Ordering: Ready cards first, then cards needing attention, then the rest. Within each group, sort
by the tightest quota first (Orca), then by name.

### Found on this device (not yet added)

A compact row of detected but unadded tools, each with its icon, version and an **Add** checkbox,
plus one **Add selected** button (the batch flow approved in v2). Tools that were not found are not
listed. Instead, "Supported tools" opens a sheet listing all six with their install commands.

### Empty states

| Case | Shows |
|---|---|
| No devices | How to connect this computer (`capybara-device` login), with the copyable command |
| Device connected, service not consented | The consent step |
| Nothing found | "No supported tools found on <device>", the supported-tools sheet and **Check again** |
| Everything added | No "Found" section at all |

## Agent detail (click a card)

A form page for one agent on one device.

| Section | Items | Notes |
|---|---|---|
| Status | Status line (as on the card), version and its minimum and tested range, executable path, install source, sign-in state and how it was determined, last checked, **Check again** | Path and source come from detection (path: **new** field). |
| Defaults | Default model: a filterable select limited to the device's live list (typing only filters; no free-form IDs, the kernel and driver validate). A saved value the device no longer lists shows as "<model> (not listed)"; it may be kept unchanged while other defaults are edited, cleared or replaced, but never set anew. At launch an unlisted default is not passed to the driver (the tool's own default applies) and the card says the default model is unavailable. Empty means the tool's own default. Default effort: the tool's efforts, or hidden if it has none. Default mode: a choice list where each mode shows its label, tier badge and one-line meaning ("asks before edits", "no prompts — full access"). Choosing a full-tier mode explains that the first send of each conversation asks for confirmation. | Saved per device × tool (as today). Agent-initiated work (plan 4) reads the same defaults and is capped by the coordinating conversation's tier. |
| Quota | Every window as a meter with its percentage left, reset countdown and absolute time; the plan name; the account (shown only here); fetched-at time; **Refresh** | Hidden when unsupported, with the reason in one line. |
| Behaviour | **Show in the new-conversation picker** (enable/disable, Orca). Turning it off hides the agent from the picker without removing it. Its card then says "Hidden", shows no start action, points to the detail page to restore it, and sorts last. | **New**: a stored flag. |
| Maintenance | Update command, login and logout commands (copyable; they run on the computer, never from the page), **Remove from Capybara** (keeps local files and history) | Remove asks for confirmation. |

## Settings (the settings button)

Plugin-wide settings only:

| Section | Items | Phase |
|---|---|---|
| Devices | The person's devices: name, online state, last seen, service version, each linking to Capybara's device page for rename and logout | 1 |
| Detection | **Check all devices now** and the last check time. The daemon also detects on every start (device connect); there is no toggle. | 1 |
| Sessions | **Stop idle sessions after** Never / 15 min / 30 min / 1 h / 4 h. The conversation is kept, and the next message resumes it. The default comes from plan 5. **Resume interrupted turns after a device restart**: Ask / Never. | 2: needs plan 5 lifecycle |
| Coordination | "Let my agents coordinate local agents on this device", per device, off by default, with the plan-4 confirmation text | Plan 4: hidden until plan 4 ships |
| Links | Only pages the viewer can open: the person's notification settings if members have one. No usage link for members (usage is super-admin only). | 1 |

Deliberately left out:
- per-agent binary path, arguments and environment (security, see Principles);
- multiple accounts per tool with automatic switching (it needs its own security design);
- terminal, scratchpad and scheduling;
- theme and language;
- costs.

## Data: what exists, what is new

| Need | Today | New work |
|---|---|---|
| Detection (installed, version, minimum, outdated, login, models, efforts, modes with tier) | `DevicesResult` / `AgentView` | Add `testedUpTo` state (untested), last checked, executable path and source |
| Quota windows | `UsageResult` (Claude, Codex, agy) | Severity is computed client-side from `leftPercent`; nothing new |
| Device last seen, service version | Device records in core | Expose them in `DeviceView` |
| Device health | None | Phase 2: device heartbeat with CPU, RAM and load (core device program) |
| Show-in-picker flag | None | A stored flag per device × tool; `targets()` omits disabled agents |
| Idle stop and resume | None | Plan 5 (session lifecycle) |

## Visual requirements for the design session

- Quota is shown as meters with a countdown, never as text alone. Reuse `UsageMeter` /
  `ContextMeter` (#2415) and extend them in design if needed.
- Status is a badge plus one sentence, and the step is a copyable command block.
- Every layout covers expanded (≥841), medium (600–840) and compact (<600), in zh and en, rendered
  in Chromium and WebKit.
- Only `@capybara-hq/design` templates and components are used. Any new component is listed first.
- Copy says 智能体 in zh, and every string goes through the plugin's copy (zh and en).

## Implementation split (after the visual pick)

| Task | Owner |
|---|---|
| Overview, detail, settings pages in the plugin (#584 rework) | Codex (UI session) |
| Detection fields (tested range, path, source, last checked), show-in-picker flag and `targets()` filter | Codex (driver session) |
| Device last seen and service version in `DeviceView` (core read) | Small: Antigravity |
| Device health heartbeat | Phase 2, own design |
| Idle stop and resume | Plan 5 |
