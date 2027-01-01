# @capybara-hq/plugin-device-docker

## 0.1.0-rc.50

### Patch Changes

- bc2f0cb: Allow the kernel to request the running kernel identity from the shared supervisor for paired Docker admission. Rebuild the E2B template with the updated agent digest.

## 0.1.0-rc.49

### Patch Changes

- a12f3fc: Report a live command in killed even when its supervisor finishes cleanup before the first process scan. Keep the final stop acknowledgement and repeated requests unchanged.

## 0.1.0-rc.48

No changes in this release.

## 0.1.0-rc.47

### Patch Changes

- 68a1517: Use SDK host matching in the egress proxy and ignore whole public suffix wildcards when matching without blocking policy updates.

## 0.1.0-rc.46

### Patch Changes

- ca31bf5: Advertise sandbox service and stream methods for kernels with Docker v2 service support.
  The plugin continues to refuse direct execution.

## 0.1.0-rc.45

### Patch Changes

- 7da0ae2: The socket proxy ACL takes core C4a's SecurityOpt rules (capybara-hq/core#2312): a container create
  carries exactly `no-new-privileges` and one inline `seccomp={…}` profile, in either order; any
  `seccomp`, `apparmor`, `label` or `systempaths` option that is not an inline profile, a lone entry,
  an extra entry or a duplicate is refused.
  
  It also takes core C4b's delete by Id: `DELETE /v1.44/containers/<64-hex>` reaches the guard
  (`p_container_id`), which admits it only for a device's egress proxy, so a stale holder never
  removes a newer proxy under the same name. A short, uppercase or longer Id, another method and
  another API version are refused.
- 2a65171: Exercise the Docker agent with only CHOWN, KILL, SETGID and SETUID after dropping all
  default capabilities. Mirror the socket proxy rule for that exact set and check that
  sandbox commands run without privileges.
- 95dd62c: Move Docker work to the kernel transport and remove the direct Engine permission. Upgrade
  the kernel and guard together, remove endpoint and egressProxyImage from deployment config,
  and use only a digest-pinned sandboxImage override. The v2 supervisor accepts binary command
  input and confines skills preparation to the skills volume.
- 870d2b9: Add sandbox service launches and leased Unix socket relays to the shared v2 supervisor.
  Update the agent tree digest. Each transport still requires a compatible kernel and image
  before it can enable service calls.

## 0.1.0-rc.44

### Patch Changes

- 908eba1: The socket proxy ACL for the Docker production transport (capybara-hq/core#2312, spec §2.5): every
  Engine path carries exactly `/v1.44/` (`_ping` and unversioned paths get 403), methods are GET, POST
  and DELETE (HEAD dropped), `GET /_capybara/challenge` and `/_capybara/attest` pass exactly and
  without a query, network names need `cap-`, and `pause` is allowed. HAProxy's backend is the
  device-engine guard's socket `/run/capybara-device-engine-guard/guard.sock`; it sets
  `x-capybara-src` from the client address over any client copy, never reuses a backend connection
  across clients (at most 256 guard connections), waits 16 min for an answer (was 8 h; an image pull
  may take 15) and ends an idle tunnel after 120 s. Image names in `images/{name}/json` refuse empty,
  `.` and `..` segments. The Docker client sends query values unencoded (`fromImage=ghcr.io/…:tag`),
  as the guard refuses `%` escapes, and refuses a value outside `[A-Za-z0-9_.:/@-]` before sending. BREAKING: the default `network` is now
  `cap-sandbox` (was `capybara-sandbox`) and the setting must start with `cap-`.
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
- 2c6b400: Upgrade note (capybara-hq/core#2312): the `network` setting must now start with `cap-`, so an
  explicitly saved `network: "capybara-sandbox"` (the old default) fails validation. Rename it to a
  `cap-` name such as `cap-sandbox`; when that network does not exist, the plugin creates it as a
  bridge with container-to-container traffic (ICC) off. A deployment on the default config needs
  nothing: the default is now `cap-sandbox`.

## 0.1.0-rc.43

No changes in this release.

## 0.1.0-rc.42

### Minor Changes

- 5c55866: Provide `device-provider@2` (BREAKING: needs the SDK and kernel that ship it; `@1` no longer loads). The
  provider declares `privateHosts` and `egressAllowlist`, no owner. Every call carries its rules: before each
  command, `create`, `resume` and `ensureService` the plugin applies them to the instance's egress proxy,
  which replaces the public network (ordered by device generation, then proxy ticket), closes the connections a narrower network no
  longer covers at once, starts closed, and admits a private host only for the command that lists it (never
  metadata, link-local, loopback or the deployment's `deniedCidrs`), reporting refused hosts as `asks` and
  reached ones as `privateAccess`. `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and
  `kill({ tags })` replace the operation surface; the staged operation runtime, the permission-support
  report, `update`, `limitsApplyAt`, `networkAllowlist`, `killAll` and `killTagged` are gone, and the image no
  longer ships `/opt/capybara-runtime`. Instances made before this version answer `gone` on resume and are
  recreated on the same files.
  The device keeps a `<name>-bg` volume (background spools, exit records and start markers, which live as long
  as the device) and the image gains `/var/lib/capybara/bg`. A host revoked for the instance still reaches work
  already running under its tag until that tag ends: private hosts are per command and the kernel owes the kill.
  
  The `<name>-egress-conf` volume now stays with the file system. It records UUIDv7 command tags and stop
  barriers. `kill` acknowledges durable cancellations in `stopped`, including unseen tags and repeated requests.
  Rebuild both the sandbox and proxy images together.
  
  A command supervisor reaps detached descendants before confirming cancellation. A failed targeted stop
  leaves unrelated work running. Managed background output survives pruning until its deadline. The proxy
  orders network changes across replicas and retires private access at command completion.
  
  Docker requires the lifecycle fence at creation and `SandboxHandle.networkFence` on every later
  rules-bearing call. The proxy rejects stale generations at publication and keeps its highest
  generation across restarts and instance replacement.
  
  `kill` rejects non-UUIDv7 tags before recording any stop in the batch.

### Patch Changes

- d1ac5a8: Keep the first launch time on an equal-fence background retry when Docker bridge
  addresses change. Refresh network denials without restoring grants or running the
  command again. Rebuild the egress proxy image with this release.
- 01c292e: Allow Docker recovery with unchanged rules and fence when bridge addresses change. Keep existing and newly observed address denials during recovery. Rebuild the egress proxy image with this release.
- 5c55866: Report confirmed background timeouts separately from ordinary exits and cancellations,
  including after suspension. Rebuild the egress proxy image to read the new exit evidence.
  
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

### Patch Changes

- 359316a: Explain the Docker proxy endpoint to the super admin. The `endpoint` field gets help text (what the
  socket proxy is, the formats, the Compose default) and a placeholder, and a new setup guide
  `docker-host` (place `extension-deployment`, in the device section of the extension page) covers
  what has to run, the bundled Compose, a proxy on the kernel's host, a separate Docker host on a
  private network, the runtime, image pre-pull and the offline route, and local development. The
  README gains the same "Run the Docker host" section.

## 0.1.0-rc.39

No changes in this release.

## 0.1.0-rc.38

### Patch Changes

- 46290c0: Explain Docker device access in Chinese and English and declare direct access to the Docker Engine through the configured proxy.
- adccb69: Devices run under gVisor's runsc by default: the deployment config's `runtime` defaults to `runsc`
  instead of `runc`, so model code from every org no longer shares the host kernel unless the super
  admin opts out with `runtime: "runc"`. A Docker daemon without runsc registered now fails `create`
  with an error naming `extensionConfig."device-docker".runtime` and the runc opt-out. Deployments
  whose daemon has no runsc must register it or set `runtime: "runc"` before upgrading.

## 0.1.0-rc.37

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.36

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.35

### Patch Changes

- ac3d848: Document that Chromium runs with `--no-sandbox` in device-docker devices: the device container is
  the isolation boundary (plugins#286).

## 0.1.0-rc.34

### Patch Changes

- bd808ce: An egress proxy on an earlier build of the configured `egressProxyImage` is replaced on resume and
  before the next use even when the reference is unchanged (a new build under the same tag, such as
  the offline route's `:local`): the proxy container's image id is compared with the configured
  image's. Only the proxy is replaced, on the same config volume and networks, so the list in force
  is kept; an instance with the egress control whose configured image lacks the control is recreated
  instead of getting a proxy that would start from its create-time labels.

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
- 61f6b65: A running instance whose egress proxy is missing, stopped or on another image than the configured one gets it back at its next
  use (a command, a service start, a resume), in every network mode, open public included, without recreating the instance; an
  instance with the egress control is rebuilt only from its config volume, as before.
- 6096092: A cloud docker device reports the hosts its egress proxy refused, with the same layers as a local
  device. The proxy answers each refusal with the SDK's sandbox proxy reason as the 403 status phrase
  (`host is not on the allow list`, `resolved to a private or reserved address`, …), which the browser
  daemon classifies, and records each command's refusals under a tag carried in that command's proxy
  credentials; a failed command's exec result reports them as `network.blocked`
  (`sandboxProxyRefusalLayer`): a name resolving to a private address gets the address note, a host
  off the allowlist the network ask. Needs `@capybara-hq/plugin-sdk` 0.1.0-rc.77.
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

No changes in this release.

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

### Patch Changes

- ae8b6f9: A command ended by a revocation, `killTagged` or a takeover now always reads as killed: the forced pass stops every matching exec before killing any, so the outer `setsid -w` can no longer report its child's SIGKILL as an ordinary exit code 9

## 0.1.0-rc.25

### Patch Changes

- b2a71fc: Refuse a project directory outside the container's workspace (`/workspace`) with
  `ProjectPathRefusedError` and a fixed English and Chinese reason, in `list` / `scan` and in the
  owner browse the kernel adds projects through, before anything runs in the instance: the kernel
  answers `device.project_refused` and the device page explains the refusal when the project is
  added, instead of a run failing on it later.
- f775c1f: The sandbox image stages the SDK's current Linux launcher (`SANDBOX_RUNTIME_SOURCE.current`, the
  one with exact file read roots; never run in the container), and staged runtime files are checked
  against the kernel SDK's `SANDBOX_RUNTIME_SOURCE.accepted` instead of one exact digest: instances
  made from an earlier image keep working while the kernel's SDK accepts what they staged, and
  operations check only the files the agent runs (`native-files.py`). Needs a kernel whose
  `@capybara-hq/plugin-sdk` lists `accepted` (the release of core#742); on an older one the device's
  support is unavailable and says why.
- ec94f5e: Device report limit values are English and Chinese text (`DeviceReportLimit.value` is
  `DeviceText` in `@capybara-hq/plugin-sdk`): device-local's limit lines read in the UI language
  and its shared directories line counts the rest as "+N more" / "；另有 N 个"; device-docker's sizes
  carry English only. device-e2b reports no limit lines and is released against the same SDK.
  
  These plugins need a kernel whose `@capybara-hq/plugin-sdk` carries `DeviceText` limit values
  (the release of core#707): an older kernel refuses their reports (string values expected), and an
  older plugin's report is refused by the newer kernel.
- d0220bc: Docker devices change their egress allowlist in place: `update` hands the egress proxy the new host
  list (wider, narrower or both) and the current `deniedCidrs` through a control socket only the
  proxy container reaches. The proxy keeps the list on the instance's config volume
  (`<name>-egress-conf`, removed with the instance), closes every connection the new list no longer
  covers, also those still resolving or connecting, and acknowledges with the list's digest; the
  sandbox container, its background processes and the connections still allowed stay. A lost proxy
  is rebuilt only from that volume (without it the instance is recreated, never rebuilt from the wider
  create-time labels). Kind changes and the empty list still recreate; instances of earlier versions
  keep the old proxy swap until their next recreate.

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

- a19297c: Renamed from `@capybara-hq/plugin-sandbox-docker` (no alias; the version continues, so the image tags
  never collide, and the image names stay). BREAKING: provides `device-provider@1` (needs
  `@capybara-hq/plugin-sdk` `^0.1.0-rc.51` and a kernel that knows the point) instead of `sandbox@2`.
  Adds the device report (a description of the container, the cpu / memory / disk it was created with,
  files reset), the static `networkAllowlist` declaration, operation scopes with `projectRoot` and
  `writeRoots` (no read roots), and a short `device-connection` setup guide in English and Chinese.

## 0.1.0-rc.21

### Patch Changes

- 4167ef5: The image stages the runtime bytes of `@capybara-hq/plugin-sdk` 0.1.0-rc.43 (`native-files.py` now
  accepts a single-file read root; the instance-boundary path is unchanged). Rebuild the sandbox image.

## 0.1.0-rc.20

### Patch Changes

- 194154d: Approval-only profiles (core R3): the container is the sandbox. `permissionSupport` reports support v2
  (`boundary: "instance"`, `restricted: null`, `outsideSandbox: false`, network `openPublic` (off under
  `refuseOpenNetwork`), `allowlist`, no per-operation hosts). The kernel's whole-instance scope runs every
  profile on the ordinary exec and file paths behind the durable admission (a writable `/` is the whole
  instance: writable roots are also readable); a narrower filesystem grant and the escalated pair are
  refused before any effect. Limits carry no `mode`, `list` / `scan` take no limits, and the image stages
  the R3 SDK runtime bytes. The egress proxy refuses exactly the SDK's closed address classes
  (`OPEN_PUBLIC_DENIED_CIDRS`; NAT64 is now closed whatever it embeds) and re-resolves a fake-IP answer
  (198.18.0.0/15) through DNS-over-HTTPS per `SANDBOX_FAKE_IP_DNS`, never dialling the fake address. Needs
  the R3 core release (`@capybara-hq/plugin-sdk@^0.1.0-rc.39`, kernel 0.1.0-rc.55; an earlier kernel refuses
  the manifest) and a rebuilt sandbox and egress image.
  
  Security review: the instance's internal network is created with `com.docker.network.bridge.inhibit_ipv4`
  and no IPv6, so the sandbox cannot reach the Docker host's services through a bridge gateway (Docker
  Engine 25 or newer, checked on first create; an instance on an older network answers `gone` on resume and
  is recreated). With a local Docker endpoint the host's own interface addresses join the egress proxy's
  denied ranges. An operation whose network is narrower than the instance's applied network (container
  labels) is refused instead of silently widened. The agent carries no restricted launch path any more
  (`exec`, `native` and `probe` are unknown commands; `direct` refuses writable scoped roots).

## 0.1.0-rc.19

### Patch Changes

- f19313f: Moves to core R1 (`@capybara-hq/plugin-sdk` 0.1.0-rc.31, `@capybara-hq/testing` 0.1.0-rc.24). The
  image restages the SDK's restricted runtime: `linux-sandbox.py`
  (b17b714a445912508d5082598af42960df550387c4a73b379561af19b0b45c87) now mediates every write-capable
  syscall in its seccomp broker against the SDK's mandatory write denies (shell startup files,
  git-global, `.envrc`, `.npmrc`, editor and agent files, hook managers, only git's ordinary internals
  inside `.git`) and is non-dumpable; `native-files.py`
  (09a78c9bb7264ad6a1fe3b1aadd4c0f489192dc47c903c7fcc42fdf405590b42) refuses that set on roots marked
  `denyWrites: true`. The provider's agent `capybara-operation.py`
  (eb7217da155ff07842ad58333b88e5b8beecc209943e7987ef3b3c6e1fd74af3) marks its direct native roots of
  a restricted scope and a restricted background output file `denyWrites: true`. The permission
  conformance now also runs the mandatory-deny cases, the ordinary-git control and the same-uid
  supervisor check (`inspect.outside`).

## 0.1.0-rc.18

No changes in this release.

## 0.1.0-rc.17

### Minor Changes

- 6f2e3e3: Implements the permission operation contract of `sandbox@2` (plugin SDK 0.1.0-rc.28): runtime
  capabilities (`permissionSupport`), a fresh immutable operation per invocation (`operation`), owner
  browsing, trusted skill and attachment preparation, `revokeOperation` tombstones and exact
  background supervision (`start`, `status`, `tail`, `readOutput`, `stop`). Restricted work runs
  through the SDK's Linux launcher (Landlock and a seccomp notification broker on the same pinned root
  descriptors as the native helper), staged root-owned and digest-checked in the sandbox image, inside
  the existing container with unchanged hardening; Full access keeps the existing environment without
  restricted filters. A restricted allowlist reaches its hosts only through a per-operation forwarder
  in front of the instance's egress proxy. Restricted support is reported only when the launcher's
  own probe passes (validated architecture, Landlock ABI 6+, seccomp listener); otherwise restricted
  operations are refused. Requires `@capybara-hq/plugin-sdk@^0.1.0-rc.28` and the matching sandbox
  image.

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.16

### Minor Changes

- b48e38e: Implements the optional `list` and `scan` calls of `sandbox@2` (plugin SDK 0.1.0-rc.24), so cloud
  devices on Docker offer projects: a `python3 -I` script run in the container as the sandbox user
  lists one directory or finds project-like directories (`.git` or `AGENTS.md`), with the
  container's `/workspace` as the whole reachable area in either mode. Requires
  `@capybara-hq/plugin-sdk@^0.1.0-rc.24`.

### Patch Changes

- a6ffe5c: File calls (`readFile`, `writeFile`, `stat`) check only the path's shape; which roots they may reach
  is the kernel's, by mode. In auto mode the file tools reach any clean absolute path in the
  instance (`Read /etc/passwd` failed with "invalid sandbox path" before), as the auto mode design
  says; sandbox mode stays held to the workspace, skills and temporary roots by the kernel.

## 0.1.0-rc.15

### Patch Changes

- c516f78: The egress proxy also refuses the Azure WireServer address `168.63.129.16`, and a new deployment
  setting `deniedCidrs` (IPv4 / IPv6 CIDRs, validated) adds the deployment's own ranges to what every
  proxy refuses (`DENIED_CIDRS`). With `refuseOpenNetwork` on, an open-public instance made before the
  setting answers `gone` on resume and auto-start, so the kernel recreates it under the rule; an
  update from an allowlist to `open-public` now recreates the instance, so its labels stay truthful.
  The README states what the proxy enforces instead of "neither mode can reach the host".

## 0.1.0-rc.14

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.
- 6c39051: The open public network is the default: `create` / `update` map `limits.network` to the egress proxy
  (`open-public`: any public host and port, with loopback, private, link-local and metadata addresses
  still refused by resolved IP; `allowlist`: the given hosts, any port). The sandbox tiers and
  `openEgress` are gone (no compatibility); the new `refuseOpenNetwork` setting refuses `open-public`
  for locked-down deployments. Needs `@capybara-hq/plugin-sdk` `^0.1.0-rc.22` and the core release that
  sends `limits.mode` / `limits.network`.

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

- 6f5eff7: Sandbox tiers (capybara-hq/core#190): `limits.tier` picks the egress proxy mode (`strict`: allowlist on
  443 / 80; `dev`: allowlist on any port plus SOCKS5, with `ALL_PROXY`, `GRPC_PROXY` and an ssh
  `GIT_SSH_COMMAND` in the container; `open`: any public host through the proxy), `dev` and `open` get
  `/dev/shm` of `min(1 GiB, memoryMb / 4)`, and the new `update` changes an instance's egress proxy in
  place or asks for a recreate (`limitsApplyAt: "instance"`). The deployment setting `allowOpenEgress`
  is replaced by `openEgress: "off" | "proxy" | "direct"` (default `proxy`; `direct` is the old shared
  bridge); an `allowOpenEgress` key now fails the config with a pointer to `openEgress`.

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

- ce8d729: The plugin ships an icon (`icon.svg`): the Docker mark from Docker's media resources (source and date in the README).

## 0.1.0-rc.5

No changes in this release.

## 0.1.0-rc.4

### Minor Changes

- 62606bf: Provide `sandbox@2`. BREAKING: needs a kernel with environments and `@capybara-hq/plugin-sdk` `^0.1.0-rc.3`.
  Files now outlive instances: the workspace and skills volumes are created by `createFileSystem` (idempotent by
  name) and kept by `destroy`; `create` on missing volumes throws `FileSystemGoneError` instead of mounting empty
  ones, and `destroyFileSystem` / `destroyFileSystemByName` remove them (legacy `cap-<conversationId>` names
  too). `exec` takes a required `tag` and an `actor`. The default sandbox and egress proxy images are now the
  published `ghcr.io/capybara-hq/capybara-sandbox[-egress]:<plugin version>`; `egressProxyImage` has no schema
  default and `sandbox.image` stays optional. Both sandbox plugins now release with one version.

## 0.1.0-rc.2

### Patch Changes

- 52b3698: Kill a command's leftover processes at the in-sandbox deadline also where `timeout` is uutils
  (Ubuntu 26.04's default coreutils), which kills only its direct child.

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
