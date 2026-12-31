# @capybara-hq/plugin-local-agents

## 0.1.0-rc.36

### Patch Changes

- 032136b: Allow explicit owner goal reads from a verified live Codex session. Command discovery never requests goal content.
- 411c0c7: Bind idle command observations to an existing owner session and recheck its working directory before confirming freshness.
- 6d5ccf1: Bind idle Claude Code and ACP command catalogs to the current local process and session. Invalidate earlier observations on replacement, loss of readiness or a new turn.
- 3019027: Validate explicit Codex goal reads against the active thread and the original time budget before reporting owner-visible fields.
- ab7f5bf: Accept command hints and goal observations separately from the host for an existing local session. These callbacks do not start a service or send a message.
- ce257c1: Add bounded request framing and read-only session validation for the local agent daemon's private supervisor channel.
- 62d2eff: Connect the daemon's idle command reader to the private session socket on supported supervisor launches.

## 0.1.0-rc.35

### Patch Changes

- d90f1e3: Show when a local device or tool is unavailable instead of suggesting that a scan is running. Give the detail page its own title while waiting for a report or returning to the list.

## 0.1.0-rc.34

### Patch Changes

- 5f5a26d: Show a delayed restart separately for each device and let owners check its status without starting the service again.

## 0.1.0-rc.33

### Patch Changes

- 4e441a7: Show the purple Qwen Code mark, the Antigravity gradient and the black GitHub Copilot robot on white tiles in both themes.

## 0.1.0-rc.32

### Patch Changes

- a951bc3: Show the color Codex icon in both light and dark themes.
- bda3833: Keep the first message pending when the host requests owner approval to start the local agent service. The kernel can resume that message after approval without showing a failed turn.

## 0.1.0-rc.31

### Patch Changes

- 52a6a92: Confirm the ordered reply fragments for eligible new Codex conversations. If policy permits,
  the platform may send up to 256 Unicode code points each from the first prompt and first visible
  reply to the configured title model. Existing conversations, failed turns and turns with extra
  user input are excluded. Manual titles take precedence.
- d9e39da: Prepare a version-gated Codex adapter for goal controls and bounded interruption.
  The adapter is internal and does not enable commands or change the current Stop button.

## 0.1.0-rc.30

### Patch Changes

- 8d7bcc6: Withhold idle status when an ACP agent reports a different session or working directory.
- cf523c0: Connect the optional private status channel on supervised launches and report changes to selected sessions from existing process evidence. Keep live indicators disabled until each driver is verified.

## 0.1.0-rc.29

### Patch Changes

- 3a4f58e: Keep a queued Codex message running if the previous turn repeats its completion before the new turn starts.
- 4dc15db: Report the last response's measured Codex context usage on a matching successful turn when the effective token capacity is available.

## 0.1.0-rc.28

### Patch Changes

- 0e0aa38: Keep command names and argument hints reported by Claude Code and ACP tools inside the current local session. Discard them when the process stops or the session changes. This prepares command suggestions without enabling command execution or requesting extra permissions.

## 0.1.0-rc.27

### Patch Changes

- d61855f: Correlate Claude Code replies with submitted inputs when supported. Ignore late replies for other inputs. An untagged success no longer dismisses a pending approval after Claude acknowledges the current input. Builds without matching echoes keep activity unknown. A conflicting result withdraws the running indicator without releasing queued input.
- 05caf68: Keep a Codex turn active when a delayed completion belongs to an earlier turn or another thread.
- c0cc374: Expose passive, placement-scoped activity snapshots inside the local agent daemon. Codex can confirm running and idle, and ACP can confirm idle. Claude Code can confirm activity when a reply identifies the current input. No observation launches a process or requests a refresh.
- d0d1b72: Keep private, per-launch recovery evidence after a confirmed exchange. Missing session or storage evidence leaves recovery unknown.
- 5ad310c: Flush session metadata before confirming a write. Keep rejected driver identity updates out of later writes by the same live session.
- e888eae: Report whether the next message can try resuming a stopped local conversation or needs a new conversation, only when the driver and its saved session agree. Missing evidence leaves recovery unknown.

## 0.1.0-rc.26

### Patch Changes

- 2d3909b: Distinguish verified questions and approvals in the conversation sidebar. Keep ambiguous requests unclassified and preserve all existing response options. Requires kernel 0.1.0-rc.235 or later.

## 0.1.0-rc.25

### Patch Changes

- b9ab682: Show the tightest current quota as a ring in the tool list. Reveal each reported window and reset time on hover, focus or tap. Keep older readings timestamped and text-only.
  
  When the host service needs approval, direct the owner to device details instead of showing an administrator policy denial.

## 0.1.0-rc.24

### Patch Changes

- 239d8a0: Start chats with detected local tools without registering them first. Manage setup, rescans,
  defaults and picker visibility per device. Quota refreshes keep available tools in place.

## 0.1.0-rc.23

### Patch Changes

- 5ac4490: Show the last measured quota and its local time after ten minutes. Hide the values after thirty minutes or when their windows reset.

## 0.1.0-rc.22

### Patch Changes

- faa3ada: Report Kimi Code subscription restrictions without marking the device signed out or blocking new conversations after a provider switch.
- 24dbbd5: Use each Codex or Claude Code model's reported effort choices in settings and when starting conversations. Clear incompatible choices on model changes and omit stale saved effort values without rewriting preferences.

## 0.1.0-rc.21

### Patch Changes

- 9b8d4b4: Recognize GitHub Copilot CLI's full ACP agent and plan mode identifiers when starting a conversation. Continue to reject unrecognized modes and unexpected switches to autopilot.

## 0.1.0-rc.20

### Patch Changes

- 46d42d1: Distinguish one-time file reads from edits on permission buttons when the local tool supplies the operation but labels its options only Allow, Reject or Deny.
- ce5427e: Link directly to device details to review changed service files when host services are already enabled. Keep separate guidance for disabled or unreadable settings.

## 0.1.0-rc.19

### Patch Changes

- f08441d: Recheck pending service status automatically without telling people that a device confirmation is required during routine refreshes.
- 98cb2d2: Recognize GitHub Copilot CLI versions printed with a trailing period and apply the existing minimum version check to them.
- 7a34172: Detect and launch Kimi Code through its npm entry when a single-version asdf shim matches the running Node installation. Keep rejecting unrecognized wrappers and legacy Python versions.

## 0.1.0-rc.18

### Patch Changes

- 7f92091: Reuse fresh device scans when adding local agents. Limit the wait for a new scan and show recovery instructions if the device is slow.

## 0.1.0-rc.17

### Patch Changes

- 6a77f44: Use bundled, theme-aware tool icons for local conversation targets and the management page.
  Requires kernel 0.1.0-rc.214 or later.

## 0.1.0-rc.16

### Minor Changes

- 395f3a9: Select detected tools together, manage defaults per device and tool, and see remaining quota in accessible meters.

### Patch Changes

- 3db53ed: Explain why outstanding requests closed and notify the viewer when a Kimi confirmation requires a mode change.
- 982a105: Expose the last device connection time and the agents service version on the management page.
- c64776f: Report typed failures and notices in the viewer's language. Mask and limit diagnostic details before storage. Warn when an executable changes during a session and recheck it on the next launch.
- 5c1bede: Identify local conversation targets with the original Claude icon or a neutral device symbol.

## 0.1.0-rc.15

### Patch Changes

- ce89793: Add bounded ACP discovery and account-aware probe caching to the daemon. Each device owner must consent again after the update.
- 853f6a7: Use the admitted SDK mapping for Claude Code, Codex and Antigravity. Antigravity now needs 1.5.30 or later and a new session for conversations created before absolute working directories were stored. Device owners must consent again after updating.
- 2fb8722: Add the ACP v1 session driver with explicit permission modes and scoped owner choices. The updated daemon requires fresh owner consent on each device.
- e2324cf: Localize permission mode names and share cached CLI version checks across detection and launch.
- 02ea528: Support Kimi Code CLI over ACP with legacy executable checks and conservative permission handling.
- afeec72: Check Claude Code and Codex login evidence before sending the first prompt. Keep custom providers and unknown login states usable.
- d34848a: Report local tool installation details at service startup and let people hide individual tools from the new conversation picker.
- e3d07dd: Offer six local agents with localized mode names, account and version guidance, and support for storing the new agent kinds.
- 9688334: Add GitHub Copilot CLI detection and ACP sessions with explicit permission modes.
- 90871d5: Add Qwen Code 0.6.1 or later to the local agent daemon. Each launch sets the admitted approval mode explicitly and excludes persistent approvals. The updated daemon requires fresh owner consent on each device.

## 0.1.0-rc.14

### Patch Changes

- 714780a: A start of the device's service that the owner denies in the machine's dialog shows "Denied on
  this computer: allow it there and try again" as soon as the kernel records the denial (the
  device's `hostServiceStarts`), instead of "not started" after 90 s, or the host services setting
  step when the denial came within the action's wait. A later read asks the owner nothing; a new
  start by the person clears it. Needs `@capybara-hq/plugin-sdk` 0.1.0-rc.137.
- a9b19a7: A start of the device's service that outlives the page action (on the isolated tier the
  person handle ends with the action) keeps the page waiting: it shows the service running as
  soon as it answers, without a reload, and after the machine's 90 s dialog shows "Not started:
  approve on this computer and try again" instead of nothing.

## 0.1.0-rc.13

### Patch Changes

- fc18dc5: A device access refusal is shown with this plugin's own text for its code, in Chinese and English,
  never the kernel's message: an isolated kernel sends one fixed message for every refusal, so only
  the code is a contract. The dead `approval_denied` entry is gone.

## 0.1.0-rc.12

### Patch Changes

- 7f874f8: Test conversation target registration, ordered draft delivery, cancellation during lookup and rejected callbacks without starting a device service. No runtime behavior changes.

## 0.1.0-rc.11

### Minor Changes

- bda09f1: Require device protocol 10 and validate each admitted launch, turn and answer against its connection and tree identity. Running work can continue offline until stopped.

## 0.1.0-rc.10

### Patch Changes

- 6888147: Deliver replies to a running Codex turn so an asynchronous question can be answered without stopping the session.
- c13d35a: Show the default permission mode in local agent controls when the owner has not selected one.

## 0.1.0-rc.9

### Patch Changes

- 5c55866: Show an error toast when a local agent action is refused, including when the tool needs sign-in.
- 5c55866: Await draft delivery and drop rejected drafts with a sanitized warning so later drafts and final messages can still arrive in order.
- 5c55866: Require protocol 9 admissions for local agent launches, turns and answers. Enforce tree deadlines, stop revoked work and reconcile recorded processes on restart.
- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.8

### Patch Changes

- 671d639: Require a machine-verified signature for local agent modes that skip permission prompts and for permission grants. Link pending approvals to the device page.

## 0.1.0-rc.7

### Patch Changes

- 60d9fd5: Explain why local agents need approval and what the device owner can do, in English and Chinese.

## 0.1.0-rc.6

### Patch Changes

- bc68c26: Requires plugin-sdk `^0.1.0-rc.115` (the device model phase 1). A consent refusal keeps the
  machine's reason (`DeviceAccessError.details.reason`): `never` shows `capybara-device services
  enable`, and a question queued on a machine without a display shows the dialog step with
  `capybara-device prompts allow <id>`.
- 52204e1: The readiness steps follow the machine's own dialogs (plugin-sdk phase 1 device model): a missing
  consent says to allow local agents in the dialog on the computer (`capybara-device prompts list`
  on a computer without a display), and a machine whose owner refused host services shows
  `capybara-device services enable`. The allow command and the outside-sandbox step are gone, and
  the device's `hostServices` replaces `outsideSandbox`.
- 0cb5fd8: Starting the host service waits for the owner's dialog on the machine: the plugin's start budget
  is 110 s (a stop keeps 45 s), and a page action starts it, waits
  about 3 s, then answers "Starting; confirm on this computer." while the start goes on in the
  background and records its outcome. The page shows a notice and polls for up to two minutes
  while a start is pending; a passive read does not start the service again meanwhile.

## 0.1.0-rc.5

### Patch Changes

- 86d0769: Declare `client.realm: "inPage"` for the browser client. The client still loads in the page under
  browser full-access review, and core will require the declaration once these versions are pinned.

## 0.1.0-rc.4

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.3

### Patch Changes

- b798a4c: Declare a purpose (zh and en) for every permission of local-agents: the conversation target it provides, its client code and page component, the `agents` device service and its six tables. Missing purposes become errors at the enforcing cutover (core task 1.5a). The keys are unchanged, but the purposes are part of the review hash, and a revision without them cannot be granted (the grant store refuses it), so installed local-agents revisions have no grant today: approve this revision on each deployment that runs local-agents.

## 0.1.0-rc.2

### Patch Changes

- a2833e0: Declare why the local agents host service runs outside the device sandbox: an inline bilingual
  purpose on `deviceAccess.hostServices`, which the permission lint requires for a full-access
  declaration. Needs plugin SDK 0.1.0-rc.102 (inline permission purposes).

## 0.1.0-rc.1

### Patch Changes

- 25fddd0: Add the local-agents plugin: Claude Code, Codex and Antigravity installed on the person's own Mac
  as conversation targets (`conversation-target@1`), run by the host device service `agents`
  (capybara-device 0.1.0-rc.57 or later on macOS, allowed on the machine with
  `capybara-device services allow local-agents.agents -c <device id>`).
  
  - The session daemon keeps one session per conversation and drives each agent's own CLI
    (`claude` stream-json, `codex app-server`, `agy acp`) in the agent's own permission mode, with
    free mode in the home directory. Agents are found on the login PATH and never through a shell,
    and they get no `CAPYBARA_*` variables. Each agent's process tree is ended on stop, with what an
    exited agent or probe left behind.
  - Events reach the conversation through a durable outbox (an epoch and an id per body, so a
    resend after a crash is dropped): completed messages split within the limits, tool activity,
    permission requests (answered by the person, never by the plugin) and turn ends. Partial text
    is coalesced (at most one live frame every 300 ms per message) and never stored on the way. The
    daemon is the one writer of the conversation's state. A request nobody can answer any more is
    closed (`external_request_closed`: `cancelled` on stop, `superseded` on an interrupt, `expired`
    at a turn's end or after a restart), and a late answer is refused without changing anything. A start whose reply was lost is taken as the next message, and a
    restart reports the interrupted turn and resumes idle sessions.
  - The conversation target lists only the agents a person added, from the cache (no call waits
    for a service start or a probe), keeps every call within 45 s and the kernel's abort, and owes
    a deleted conversation's removal to the device until it is done.
  - The Local agents page (本地智能体) shows each personal device's agents with version, login and
    usage windows (weekly and 5-hour, refreshed in the background past 10 minutes or on demand).
    Adds are checked against what the device reports, and stay pending with the step to take while
    consent or the outside-sandbox ceiling holds them back. The page also sets each agent's default
    model, effort and mode.
