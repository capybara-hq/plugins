# @capybara-hq/plugin-device-e2b

## 0.1.0-rc.50

### Patch Changes

- bc2f0cb: Allow the kernel to request the running kernel identity from the shared supervisor for paired Docker admission. Rebuild the E2B template with the updated agent digest.

## 0.1.0-rc.49

No changes in this release.

## 0.1.0-rc.48

### Patch Changes

- 37217e7: Explain how to build a private E2B template from platform settings and when to enter a verified alias manually.

## 0.1.0-rc.47

### Patch Changes

- ecbb072: Migration 0004 permanently drops legacy E2B tables and stranded work. Before upgrading,
  fence and drain old providers, run `capybara devices e2b cleanup-legacy`, review the dry
  run, then run `capybara devices e2b cleanup-legacy --confirm <digest>` with the printed
  digest. Review `unattributed` VMs in the E2B dashboard. Plan E2B downtime to disable
  `device-e2b`, upgrade it while disabled, then enable it again. A staged upgrade fails with
  `Staged migration plugin_device_e2b/0004_drop_legacy_tables.sql must be expand-only`.

## 0.1.0-rc.46

No changes in this release.

## 0.1.0-rc.45

### Patch Changes

- e97f5b5: Move E2B device work to the kernel transport. Drain old revisions before switching.
  This release preserves their unused tables. Configure the HTTPS origin, sandbox domain, reviewed template and other deployment
  settings explicitly. Follow the matching kernel's upgrade guide for legacy sandbox cleanup.

## 0.1.0-rc.44

### Patch Changes

- dc18bb5: The sandbox image ships the in-container agent of image contract v2 under `/opt/cap`
  (`/opt/cap/supervisor` and `/opt/cap/init`, core#1519): one framed dispatcher for commands,
  their status, tail and kill, file reads, writes and commits, list, scan, `settle`, `harden`
  and `version`, with the integrity and no-escalation checks (/workspace walked for setid files once per incarnation by `settle` and `harden`). Commands run under a root per-tag
  supervisor (a child subreaper) that drops only the command to `sandbox`, with every record that
  decides a stop, settle or verification written by root under `/var/lib/capybara/cmd`
  (output spools root:sandbox 0640). Every subcommand starts as root and makes itself non-dumpable;
  sandbox work (status, tail, file reads and writes, list, scan) runs in a child dropped to
  `sandbox`, so no sandbox process can trace a dispatcher, and `version` and `harden` probe that.
  Agent commands themselves stay dumpable, as before (same user, same trust). Commands get a fixed
  base environment, never the dispatcher's. No setuid or setgid file is allowed outside the
  allowlist, including one owned by `sandbox` or `capybara-svc`. The image
  also drops PAM's `nullok` and su's `pam_rootok`.
  The provider keeps its current scripts until the transport moves to the contract. The device-e2b
  README's own-template recipe now passes the image directory as the build context.
- 9fa419e: A template auto-build that fails at its `[base]` step (pulling the image) is rebuilt once without
  E2B's build cache. E2B caches a failed pull under the step's hash and answered every later build of
  the same image with it (seen with 0.1.0-rc.42). A second failure is the usual error pointing at the
  `template` setting; other build failures are never forced.
- 9fa419e: A tagged kill of a foreground command no longer races its wrapper shell: the wrapper's process
  group dies first, so the run is never reported as an ordinary exit 137. The command runs in a
  subshell that redirects its stderr only in the child that becomes `timeout`, so the shell's
  "Killed" job report (dash writes it while a command's redirections are still in effect) never
  lands in the command's output.

## 0.1.0-rc.43

### Patch Changes

- 059310f: The deployment config checks `domain` with a refinement instead of a JSON Schema `pattern`, so the
  schema stays inside the isolated tier's deployment config subset. Accepted values are unchanged.
- bf2c631: Calls that need the same network change no longer fail when they run in parallel: a call that finds
  another call's network update in flight waits for it to settle (at most 5 s) and then runs. Rules
  superseded by a newer call still fail at once. A VM where a login account's process ran before the
  boot's hardening is cold-restarted once and hardened again; if that does not clear it, the error
  says to suspend and resume the device. Where Yama exists, the hardening raises `ptrace_scope` to at
  least 1, and it refuses the VM when it cannot.
- de1871c: Every VM is hardened as root before its first sandbox-user command, on create, resume and every
  connect. E2B's template build adds `user` with an empty password and passwordless sudo, so the
  sandbox user could become root through `su user` and `sudo`. The provider locks accounts with empty
  passwords (root included), locks `user` and gives it no shell, empties the admin groups, deletes
  `NOPASSWD` sudoers rules and PAM's `nullok`. It then verifies that state, plus supplementary
  groups, sudoers (continued rules, `visudo -c`), the su and sudo PAM stacks, setuid files and file
  capabilities on every mount that is not `nosuid`, and that no login account ran a process before
  the boot's first hardening. A VM that fails the check is refused.

## 0.1.0-rc.42

### Minor Changes

- 5c55866: Provide `device-provider@2` (BREAKING: needs the SDK and kernel that ship it; `@1` no longer loads). The
  provider declares `egressAllowlist` and no `privateHosts`: private addresses are E2B's own infrastructure,
  refused by `denyOut` in every policy, never asked or reported, and a failed command that names one gets the
  documented text in its stderr. Every call carries its rules: a file system is made closed, and `create`,
  `resume`, `ensureService` and every command put the public network of the latest rules in force on the VM
  (`PUT /sandboxes/{id}/network`, only when it differs), so a narrower allowlist applies at once to running
  work. `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill({ tags })` replace the
  operation surface; the staged operation runtime and its agent, the permission-support report, `update`,
  `appliedNetwork`, `limitsApplyAt`, `networkAllowlist`, `killAll` and `killTagged` are gone.
  A narrowing network stops existing work before and after updating E2B. File calls also carry rules.
  E2B's metadata service remains reachable under every policy (design §6.5, plugins#521).
  
  Review and approve the new database permission for the `instances`, `commands` and `stop_receipts` tables.
  These retain UUIDv7 command history and cancellation requests across replicas and pauses. `kill` reports
  durable acknowledgements in `stopped` and leaves paused work pending until resume. Exact stop
  receipts survive command pruning until the VM binding is removed.
  
  Upgrade retains device files. The provider cold-stops legacy instances and rebuilds them on the
  same files through a kernel-authorized create. A pending legacy snapshot reports
  `DeviceReplacementRequiredError` until that create can discard its memory. Allow two minutes
  for the command clock window before retrying. Missing or hidden bindings never authorize deletion. Keep the API endpoint stable.
  
  The provider now confirms background launches, writes managed output at the supplied path and
  preserves the entire artifact beyond the tail cap. A fresh replica can finish cleanup after a
  confirmed network change. Cross-replica network updates reject stale policies. An ambiguous
  outstanding update leaves the device unavailable until reconciled. Directory-scoped writes are
  refused. A verified survivor of a targeted stop may require a cold restart of the running VM.
  
  `kill` rejects non-UUIDv7 tags before accessing history or retiring a VM. Old UUIDv7 stop receipts remain valid.

### Patch Changes

- 5c55866: Report confirmed background timeouts with the supervisor's exit record. Keep ordinary
  exit codes 124 and 137 distinct, even after a provider reconnect.
  
  Preserve foreground output on a tagged kill and report a null exit code. A command that
  exits with status 137 on its own keeps that numeric status.
- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.41

### Patch Changes

- b472401: Build against the stage 1 device SDK. An operation scope now carries either owner `rules` (for a
  device with an owner) or `filesystem` and `network`. These devices have no owner, so they still run
  only the filesystem and network form. A scope with `rules` is refused before any effect, with
  `SandboxPermissionUnsupportedError`. Nothing else changes.

## 0.1.0-rc.40

No changes in this release.

## 0.1.0-rc.39

### Patch Changes

- b798a4c: Declare the `net.privateEndpoints` alias each plugin may be granted for its platform endpoint (`permissions.net.privateEndpoints`, core #1523): `object-store` for object-store-s3; `llm-gateway` for anthropic, openai, openai-compatible, ark, bailian and deepseek; `e2b` for device-e2b; `telegram-api` for telegram; `web-gateway` for jina. From the enforcing cutover, an operator's alias admits a plugin only when the plugin declares that alias name and its revision grant holds the key; the new key needs a new approval of a plugin that is not a bootstrap plugin. Requires plugin-sdk 0.1.0-rc.106 and a kernel that knows the field (0.1.0-rc.152 or later): an older kernel refuses the manifest.

## 0.1.0-rc.38

### Patch Changes

- 7988d49: Explain E2B device access in Chinese and English and route control-plane and sandbox requests through the platform's network broker.

## 0.1.0-rc.37

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.36

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.35

No changes in this release.

## 0.1.0-rc.34

No changes in this release.

## 0.1.0-rc.33

### Patch Changes

- 677f965: A read or write of a FIFO, device or other special file names its cause (capybara-hq/core#907,
  step 2 of the runtime change): device-docker restages `native-files.py` from
  `@capybara-hq/plugin-sdk` 0.1.0-rc.79's `current` (digest `41cf54ea…`, checked against the host
  SDK's `accepted`, so kernels before and after the promotion both work), and both providers' agents
  answer `NOT_REGULAR_FILE` when the helper they run raises `NotRegularFile` (an older staged helper
  keeps the generic code).

## 0.1.0-rc.32

### Patch Changes

- 86be1d7: A failed native file operation names its cause (capybara-hq/core#907): the native helper's error
  code is mapped with the SDK's `nativeFailureText` (`ENOENT`, `ENOTDIR`, `ENOSPC`, …) instead of
  "Native operation failed (CODE)". Needs `@capybara-hq/plugin-sdk` 0.1.0-rc.78.

## 0.1.0-rc.31

### Patch Changes

- 9a76b71: The sandbox image ships ripgrep (`rg`), which the kernel's Grep and Glob prefer so ignore files such as
  `.gitignore` are honored (they fall back to GNU grep / find without it). The E2B plugin builds its
  template from the same image, so a new version picks it up.
- 942022a: Device services roll onto an upgraded plugin's files on device-docker and device-e2b as on local
  devices: the service manager records the digest of the files a service started from, reports it as
  `filesDigest` (`sha256:…`, the SDK's digest), keeps a running service on the same files and, on
  other files, stops it once the new files are there or were sent and checked, then starts it on
  them. The browser daemon answers the kernel's roll check (capybara-hq/core#879) busy while the
  person holds control or a handoff younger than 30 minutes waits, so a roll waits for a later
  call (a handoff nobody ends no longer holds it).
  A navigation the device's network change dropped (`ERR_NETWORK_CHANGED`: Wi-Fi, a VPN, a container
  network) is followed if Chromium keeps it going and run again otherwise, a few times within its
  deadline; a request it dropped has its host checked against the proxy, as a failed tunnel does.
- 1bce866: A new E2B device starts device services (the browser): the shared service manager answered the kernel's first `ifRunning`
  ensure with "this device's image predates isolated device services" because an E2B VM's /run is a fresh tmpfs, so the run root
  the provider makes before a start did not exist yet. An `ifRunning` ensure now only reads and answers stopped there.

## 0.1.0-rc.30

### Patch Changes

- 8eed389: Device services run as their own user (plugins#210): device-docker and device-e2b start the service manager, every service and
  the socket relay as `capybara-svc` (uid 1100), with its state under `/var/lib/capybara/svc` and its sockets under
  `/run/capybara-svc`, both private to that user, so agent commands (the sandbox user) can neither read a browser profile nor reach a
  service's socket or process. Services are keyed by their id `<extension>.<name>` (core#817). The sandbox image ships the browser
  plugin's pinned Chromium (full build) read only in `/opt/capybara-browsers` (plugins#209); device-docker moves service state to a
  new `<name>-services` volume and removes the old `-svc` one; device-e2b prepares the user on VMs from older templates.
  device-docker recreates (answers `gone` on resume for) instances made before isolated services; device-e2b kills the old services
  on VMs from older templates; device-local answers a machine older than service ids with "update capybara-device".

## 0.1.0-rc.29

### Patch Changes

- 43de0a8: Device services and streams (browser use): `ensureService`, `stopService`, `serviceStatus`, `serviceRequest` and `openStream`. A service is one long-lived Node process per device and name, started detached as the sandbox user with its state directory under `/var/lib/capybara/svc/<name>`, outside the workspace (Docker: the device's new `<name>-svc` volume, kept and removed with its files; E2B: the VM's disk), files written without following links, and the instance's network (Docker: the egress proxy variables). Requests and streams go through an inline socket relay, so every existing instance can use them; unread stream messages are bounded.
  
  Service files go digest first: a restart of an unchanged service moves no file bytes. Services get `CAPYBARA_SERVICE_WORKSPACE` (the device's workspace root).
  
  Docker: with `volumeDriver` the `<name>-svc` volume is sized `min(diskMb, 2048)` MB, a stale one left from a lost file system is removed when the file system is made anew, and the service state and run directories are refused as operation roots. A stream's reader that stops reading closes it.

## 0.1.0-rc.28

### Patch Changes

- b240351: Implements the optional `DeviceProvider.appliedNetwork` (device-provider@1, plugin-sdk rc.67): a
  pure read of the network the VM records (`GET /sandboxes/{id}`), never connecting, resuming or
  re-applying anything. No network reads as an empty allowlist; an unrecognized policy (an earlier
  version's open-public deny list) reads as null, so the kernel applies the desired limits again
  through `update`. This narrows a stale holder's late network update, which the plugin cannot
  fence, at the next lifecycle step (core#766). Needs `@capybara-hq/plugin-sdk` 0.1.0-rc.67.

## 0.1.0-rc.27

### Patch Changes

- dec89ee: device-docker honors the kernel's fence token (core design device update fencing, core#748). The
  egress proxy stores the highest token it applied next to its list (`allow.json` gains `fence`, the
  proxy starts from `FENCE` without a file) and refuses an apply with a lower one inside its
  serialized apply (`code: "stale-fence"`, mapped to `StaleFenceError`); `ifDigest` is gone. `create`
  stamps the token on the sandbox container and the proxy (`dev.capybara.sandbox.fence`), refuses to
  replace an instance holding a higher token, and returns a handle naming its incarnation
  (`{ id, fence }`): a call on a handle whose instance was replaced under the same name answers
  `SandboxGoneError`. `destroy` / `destroyByName` refuse an instance a newer holder created. The egress
  control moves to version 2 (`dev.capybara.sandbox.egress-control=2`, also on the proxy image):
  instances of earlier versions, and every `update` from a kernel that sends no token, answer
  `recreate` for an allowlist change, so each existing instance is rebuilt fenced once, at its first
  network change. device-e2b ignores the token (its network write is unconditional) and its README
  states the residual race. Builds against plugin-sdk 0.1.0-rc.64.
- fd77b82: The deployment config is marked platform-only (unified plugin config, core#720): this plugin has no
  org-bound entry, so an org never overrides its fields.

## 0.1.0-rc.26

No changes in this release.

## 0.1.0-rc.25

### Patch Changes

- b2a71fc: Refuse a project directory outside the container's workspace (`/workspace`) with
  `ProjectPathRefusedError` and a fixed English and Chinese reason, in `list` / `scan` and in the
  owner browse the kernel adds projects through, before anything runs in the instance: the kernel
  answers `device.project_refused` and the device page explains the refusal when the project is
  added, instead of a run failing on it later.
- ec94f5e: Device report limit values are English and Chinese text (`DeviceReportLimit.value` is
  `DeviceText` in `@capybara-hq/plugin-sdk`): device-local's limit lines read in the UI language
  and its shared directories line counts the rest as "+N more" / "；另有 N 个"; device-docker's sizes
  carry English only. device-e2b reports no limit lines and is released against the same SDK.
  
  These plugins need a kernel whose `@capybara-hq/plugin-sdk` carries `DeviceText` limit values
  (the release of core#707): an older kernel refuses their reports (string values expected), and an
  older plugin's report is refused by the newer kernel.

## 0.1.0-rc.24

### Patch Changes

- 19123cd: Device reports say how to change the device's limits (`changeHint`): device-local names the
  computer's owner and the `capybara-device ceiling set -c <device id> …` command on that computer;
  device-docker and device-e2b name the super admin's settings and the device's network setting.
  device-local's permission support names the owner (`limitedBy`) for a crossing the owner's
  ceiling keeps closed, so refusals name the owner's limit instead of the provider's, and its
  description says the owner keeps every call in the sandbox instead of "never runs outside".

## 0.1.0-rc.23

### Patch Changes

- 01eca7e: Security: the exec wrapper no longer looks up `setsid`, `timeout` or its own tools on the image's
  PATH, whose first entry (`/workspace/.cache/npm-global/bin`) the sandbox user can write. A
  planted `timeout` there could lift the in-sandbox time limit, and planted tools could defeat the
  kill scripts or run as root during a `/skills` write. `setsid` starts by absolute path (Docker) or
  through a lookup on the system PATH (E2B), `timeout` is resolved on the system PATH
  (`/usr/sbin:/usr/bin:/sbin:/bin`, root-owned) inside the wrapper, and every other provider-run
  script gets that PATH; only the user's command keeps the image's PATH (#106).

## 0.1.0-rc.22

### Minor Changes

- c3dc584: Renamed from `@capybara-hq/plugin-sandbox-e2b` (no alias; the version continues with device-docker's,
  one fixed group). BREAKING: provides `device-provider@1` (needs `@capybara-hq/plugin-sdk`
  `^0.1.0-rc.51` and a kernel that knows the point) instead of `sandbox@2`. Adds the device report (a
  description of the microVM naming the metadata-service residual, files reset), the static
  `networkAllowlist` declaration (also under `domainAllowlist: false`, which degrades to no network),
  operation scopes with `projectRoot` and `writeRoots` (no read roots), and a short
  `device-connection` setup guide in English and Chinese.

## 0.1.0-rc.21

No changes in this release.

## 0.1.0-rc.20

### Patch Changes

- 194154d: Approval-only profiles (core R3): the microVM is the sandbox. `permissionSupport` reports support v2
  (`boundary: "instance"`, `restricted: null`, `outsideSandbox: false`, network `openPublic`, `allowlist`
  (off when `domainAllowlist` is), no per-operation hosts). The kernel's whole-instance scope runs every
  profile (a writable `/` is the whole instance: writable roots are also readable); a narrower filesystem
  grant and the escalated pair are refused before any effect. Limits carry no `mode` (the "limits carry no
  mode" error is gone), `list` / `scan` take no limits, `open-public` denies every closed IPv4 class of the
  SDK table (metadata, multicast, reserved and the fake-IP range too; the MMDS residual stays), and the
  runtime directory is named after every staged file, so new SDK bytes stage a fresh one. Needs the R3 core
  release (`@capybara-hq/plugin-sdk@^0.1.0-rc.39`, kernel 0.1.0-rc.55; an earlier kernel refuses the
  manifest).
  
  Security review: an operation whose network is narrower than the VM's applied policy (read from `GET
  /sandboxes/{id}`) is refused instead of silently widened; an open-public VM made with an earlier, shorter
  deny list gets the current policy re-applied on resume and on the next operation (a failed re-apply is
  retried; a failed `update` answers `recreate`), so no device is left refusing every command. The README
  records the live findings for `0.0.0.0/8` and the MMDS fields.

## 0.1.0-rc.19

### Patch Changes

- f19313f: Moves to core R1 (`@capybara-hq/plugin-sdk` 0.1.0-rc.31, `@capybara-hq/testing` 0.1.0-rc.24); the
  VM stages the new SDK runtime files on first use. The provider still ships Full access only, a known
  limitation accepted by the maintainers: the tested template's kernel has Landlock ABI 2, below the
  launcher's ABI 6, so restricted profiles are reported unavailable and refused before any effect;
  the README says so.

## 0.1.0-rc.18

### Minor Changes

- 2186c54: Implements the permission operation contract of `sandbox@2` (plugin SDK 0.1.0-rc.28):
  `permissionSupport`, a fresh immutable operation per invocation (`operation`), owner browsing,
  trusted skill and attachment preparation, `revokeOperation` tombstones and exact background
  supervision (`start`, `status`, `tail`, `readOutput`, `stop`) for Full access. The provider stages
  its operation runtime (the SDK native helper and launcher, plus its own agent) in the VM as root,
  digest-checked, and keeps root-owned records on the VM's disk. Restricted profiles are reported
  unavailable with the template's own facts: the SDK launcher needs Landlock ABI 6, and the tested E2B
  template runs Linux 6.1 with Landlock ABI 2; restricted grants are refused
  before any effect, never widened to Full access. Full access keeps the VM's OS user, environment
  and network; no conversation grant updates the VM network. Requires
  `@capybara-hq/plugin-sdk@^0.1.0-rc.28`.

## 0.1.0-rc.17

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.16

### Minor Changes

- b48e38e: Implements the optional `list` and `scan` calls of `sandbox@2` (plugin SDK 0.1.0-rc.24), so cloud
  devices on E2B offer projects: the same `python3 -I` script as the Docker plugin runs in the
  sandbox as the sandbox user, with `/workspace` as the whole reachable area in either mode. A
  template without python3 gets a clear error. Requires `@capybara-hq/plugin-sdk@^0.1.0-rc.24`.

### Patch Changes

- a6ffe5c: File calls (`readFile`, `writeFile`, `stat`) check only the path's shape; which roots they may reach
  is the kernel's, by mode. In auto mode the file tools reach any clean absolute path in the
  instance (`Read /etc/passwd` failed with "invalid sandbox path" before), as the auto mode design
  says; sandbox mode stays held to the workspace, skills and temporary roots by the kernel.

## 0.1.0-rc.15

### Patch Changes

- b0513d0: Map `open-public` instead of refusing it: internet access (`allow_internet_access: true`) with
  `denyOut` of the private, loopback, CGNAT and link-local ranges (`10/8`, `172.16/12`, `192.168/16`,
  `127/8`, `169.254/16`, `100.64/10`, `fc00::/7`, `fe80::/10`, `::1/128`), at create and through the
  live network update, so auto mode runs on E2B. The E2B metadata service (MMDS, `169.254.169.254`)
  stays reachable inside the sandbox whatever `denyOut` says, under an allowlist too; the README and
  the manifest now state it as a residual E2B exposure in both modes.

## 0.1.0-rc.14

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.
- 01e0afd: Map `limits.network` to E2B's network policy (an allowlist, or no network) and refuse `open-public`:
  E2B cannot block the sandbox's metadata endpoint even with `denyOut`, so the plugin never opens the
  network. The `openEgress` / `allowOpenEgress` settings are gone, and an older kernel's `tier` /
  `egress` limits are refused instead of guessed. The allowlist's `denyOut` also carries the IPv6
  loopback, link-local and unique-local ranges.
  
  Existing E2B devices created with the open network will fail on their next create / update after
  the upgrade: the provider now refuses `open-public`, and auto mode always carries it. Move the org's
  cloud network to an allowlist, or run the device on the Docker provider.

## 0.1.0-rc.13

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.12

### Patch Changes

- 4210a66: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.17 (the SDK with sandbox tiers) and
  @capybara-hq/plugin-model-fake 0.1.0-rc.17. sandbox-docker and sandbox-e2b drop their local tier
  types (`SandboxTier`, `TierLimits`, `TieredSandboxLimits`, `TieredSandboxProvider`) for the SDK's
  `SandboxLimits.tier`, `update` and `limitsApplyAt`. lark and slack label the approval state
  `skipped` (the person sent a message instead of deciding).

## 0.1.0-rc.11

### Patch Changes

- 0702689: Sandbox tiers: the setting `openEgress: "off" | "proxy" | "direct"` (default `"proxy"`) replaces
  `allowOpenEgress` (the old key fails with a pointer to it); on E2B `"proxy"` and `"direct"` both mean
  plain internet access. `limitsApplyAt: "fileSystem"` and `update`, which resumes the sandbox and
  replaces its egress through `PUT /sandboxes/{id}/network`, so a tier change no longer needs a file
  reset.

## 0.1.0-rc.10

### Patch Changes

- 202e2c0: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.14 and @capybara-hq/plugin-model-fake
  0.1.0-rc.14 (the new UI parts).

## 0.1.0-rc.9

### Patch Changes

- bd696b4: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.11, @capybara-hq/testing 0.1.0-rc.14,
  @capybara-hq/plugin-tools 0.1.0-rc.12 and @capybara-hq/plugin-model-fake 0.1.0-rc.11 (client
  extensions).

## 0.1.0-rc.8

### Patch Changes

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).
- fb5d4cd: Follow core's rename of environments to devices: sandbox resource names are now `cap-device-<id>` (Docker egress proxy and volumes derive from it), and the docs, error text and tests use device vocabulary.

## 0.1.0-rc.7

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.6

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): the E2B symbol from the E2B brand page (source and date in the README).

## 0.1.0-rc.5

### Patch Changes

- 835f3e8: Kill a command's children that left its session. Every exec carries `CAPYBARA_EXEC=<control file>`, and the kill
  scripts (timeout, abort, `killTagged`, `killAll`, the in-sandbox deadline) also SIGKILL the processes whose
  environment has it; when some are still there, the sandbox reboots. Real envd ends the output stream when the
  command exits, so before this a `setsid` child kept running and the reboot fallback never fired. README: a paused
  sandbox's network rules cannot be changed (verified on E2B).

## 0.1.0-rc.4

### Minor Changes

- 62606bf: Provide `sandbox@2`. BREAKING: needs a kernel with environments and `@capybara-hq/plugin-sdk` `^0.1.0-rc.3`.
  Files now outlive instances: `createFileSystem` makes a sandbox that is paused without memory and is the file
  system, `destroy` / `suspend` only pause it, `create` reconnects it and throws `FileSystemGoneError` when E2B
  reports it gone, and `destroyFileSystem*` delete it (legacy names too). The `template` setting is now
  optional: when empty, a template is built from the published image
  `ghcr.io/capybara-hq/capybara-sandbox:<plugin version>` under the non-public alias `capybara-sandbox-<tag>`
  and the build status is polled until ready. Both sandbox plugins now release with one version.

## 0.1.0-rc.3

### Patch Changes

- 77392eb: A stopped or timed-out command's process stream now ends at once. An abort of the request alone sometimes left a body that was already being read untouched under load, so a command that had to be recovered by a reboot waited until its last process closed the output.

## 0.1.0-rc.2

### Patch Changes

- 52b3698: Kill a command's leftover processes at the in-sandbox deadline also where `timeout` is uutils
  (Ubuntu 26.04's default coreutils), which kills only its direct child.

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
