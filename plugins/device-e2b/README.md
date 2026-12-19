# @capybara-hq/plugin-device-e2b

The E2B implementation of devices (`device-provider@2`): one E2B sandbox per device (E2B cloud or self-hosted E2B). E2B has no volume
separate from a micro-VM, so the device's file system **is** the E2B sandbox kept paused without memory, and an instance is the same sandbox
resumed through connect. It can run alongside `@capybara-hq/plugin-device-docker` and other device providers (`device-provider@2` is a multi
point: each device stays bound to the provider that made it), and uses the same image. Renamed from `@capybara-hq/plugin-sandbox-e2b` (no alias:
devices made by the old plugin read as unavailable and are recreated).

**Device page**: `report` describes the device as an E2B sandbox (microVM) whose files are kept by pausing it, names the metadata-service residual
(see "Network policy"), lists no limits (the template fixes cpu, memory and disk) and offers a files reset. New devices are made from the short
`device-connection` guide (`guides/connect.md`): name it and create it.

## Provider declarations

| Declaration | Value | What it means |
| --- | --- | --- |
| `owner` | `false` | The platform or org consents when it enables the provider. The sandbox covers the whole instance, with or without a project. |
| `outsideSandbox` | `false` | Commands stay inside the instance. |
| `privateHosts` | `false` | Private hosts are refused without asking. See the metadata exception below. |
| `egressAllowlist` | `true` | Public internet is open or restricted to an allowlist. The org may narrow the platform default. The instance has its own loopback. |
| `hostServices` | `false` | Services run inside the instance. |

For `kill({ tags })`, `killed` lists live commands actually stopped. Only `stopped` confirms that
a tag cannot start or continue, even after a lost reply. Retry cancellation for missing tags.
A `too_old` result leaves the outcome unknown. Never rerun the command.

## Deployment config

| Key | Default | Description |
|---|---|---|
| `apiKey` | (required, secret) | E2B API key (`e2b_…`) |
| `template` | (empty) | Template name or id. Empty: the plugin builds the template `capybara-sandbox-<tag>` from the published image on first use (see "Template") |
| `apiUrl` | `https://api.<domain>` | Control plane API address; for self-hosted E2B, use your own address |
| `domain` | `e2b.app` | Sandbox domain: the envd address is `https://49983-<sandbox id>.<domain>`; when the API returns the sandbox's own `domain`, the returned one wins |
| `timeoutSeconds` | `3600` | Sandbox timeout (60–86400 seconds); when it expires E2B **auto-pauses** (does not delete), see "Lifecycle" |
| `domainAllowlist` | `true` | Whether E2B supports a per-domain network allowlist; set `false` for self-hosted versions that do not, and an allowlist degrades to no network with a warning |
| (removed) `openEgress` / `allowOpenEgress` | — | Both fail the strict schema with a pointer to the network policy: the rules of each call decide the network (see "Network policy") |

```bash
export CAPYBARA_EXTENSIONS='["@capybara-hq/plugin-device-e2b"]'
export CAPYBARA_EXTENSION_CONFIG='{"device-e2b":{"apiKey":"e2b_…"}}'
```

The deployment config schema is strict: extra keys are errors. The kernel config `sandbox.image` has no effect on this plugin: `device-provider@2` passes
the image only to `create`, but on E2B the image is fixed when the file system (the E2B sandbox) is created, from the template.

## Template (the same image as the Docker plugin)

**Built for you (default).** With `template` empty, the first `createFileSystem` of a provider instance looks up the alias
`capybara-sandbox-<tag>` (`GET /templates/aliases/{alias}`); when it does not exist, it builds that template from the image
`ghcr.io/capybara-hq/capybara-sandbox:<tag>` with the calls `Template.build(Template().fromImage(image), alias, { cpuCount: 1, memoryMB: 2048 })`
makes in `e2b@2.58.0` (`POST /v3/templates`, `POST /v2/templates/{templateID}/builds/{buildID}` with `{fromImage, steps: [], force: false}`,
then `GET /templates/{templateID}/builds/{buildID}/status?logsOffset=` every second until `ready`, at most 30 minutes and never past the
extension's lifetime (`ctx.signal`); `error` fails with E2B's reason and tells you to set `template`). E2B credentials alone are enough.
`<tag>` is **this plugin's own version**: the images are published by this repository's images workflow tagged with device-docker's version,
and device-docker and device-e2b are one changesets `fixed` group, so both always share one version (= the image tag). The alias replaces
each `.` with `-` (`0.1.0-rc.3` → `capybara-sandbox-0-1-0-rc-3`), so a new version builds a new template and an existing one is reused.
**Only a private template of your team is used:** the alias is a predictable name, so an alias lookup answering `public: true`, or 403 (an
alias of another team), and a build request answered 403 / 409 or creating a public template fail with "template alias … is owned by another
E2B team or is public; set the device-e2b setting `template` to a template of your own"; the plugin never runs sandboxes from a template it
did not build or you did not name. The result is memoised per provider instance (a failure is not); concurrent first uses share one build, and two replicas
starting at once may both build (wasteful but correct). An alias that exists does not mean its build is ready (another replica's build in flight,
or a failed build): when creating a sandbox from it answers E2B's 404, the plugin builds the alias itself, polls until ready and retries once.
CPU and memory are the kernel's defaults (1 core, 2048 MB); E2B templates are amd64.
**Unverified: the image's `ENV`.** The image sets the package cache variables (`npm_config_cache`, `PIP_CACHE_DIR`, `XDG_CACHE_HOME`, …,
all under `/workspace/.cache`) and `NODE_USE_ENV_PROXY=1` with `ENV`. Whether a template built with `fromImage` (or your own
`fromDockerfile` template) passes them to the processes envd starts is not yet confirmed on real E2B; the live test logs it
(`[e2b-live] image env: …`). Without them caches land in the tools' defaults under `HOME` (`/workspace`), so they still persist with the
files. `NODE_USE_ENV_PROXY` has no effect on E2B (no proxy variables are set there).

**Your own template.** Set `template` to a template name or id, for example one built from `plugins/device-docker/image/Dockerfile`
(E2B's Template SDK parses the Dockerfile's FROM / RUN / COPY / ADD / WORKDIR / USER / ENV / ARG / CMD / ENTRYPOINT). From the repository root:

```bash
export E2B_API_KEY=e2b_…           # for self-hosted, also set E2B_DOMAIN / E2B_API_URL
mkdir -p /tmp/e2b-build && cd /tmp/e2b-build && npm init -y >/dev/null && npm i e2b@2.58.0
cat > build.mjs <<'EOF'
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { defaultBuildLogger, Template } from "e2b";
const dockerfile = readFileSync(process.argv[2], "utf8");
// the Dockerfile's COPY (the /opt/cap agent) reads from the image directory
const template = Template({ fileContextPath: dirname(process.argv[2]) });
await Template.build(template.fromDockerfile(dockerfile), "capybara-sandbox", {
  cpuCount: 1,        // matches the kernel's sandbox.cpu default
  memoryMB: 2048,     // matches the kernel's sandbox.memoryMb default
  onBuildLogs: defaultBuildLogger(),
});
EOF
node build.mjs <repo path>/plugins/device-docker/image/Dockerfile
```

Then set `template` to `capybara-sandbox`. Image conventions (the plugin depends on them): the user `sandbox` (uid 1000), with HOME and the working directory at
`/workspace`; `/skills` owned by root (0755); `/opt/capybara` owned by root and 0700; `runuser` / `setsid` (util-linux),
`pkill` / `pgrep` (procps) and GNU coreutils installed. Rebuild the template after changing the Dockerfile.

## Lifecycle

| `device-provider@2` | E2B call |
|---|---|
| `createFileSystem` | Lists by the metadata `capybara-sandbox-name=<name>` (`GET /v2/sandboxes?metadata=…&state=running,paused`, paginated) and returns an existing sandbox of that name (the kernel may have stopped before recording the handle); otherwise ensures the template (above), `POST /v2/sandboxes` (`templateID`, `metadata`, `timeout`, `autoPause: true`, `autoPauseMemory: false`, `secure: true`, `allow_internet_access: false`: a file system is made with no network, the rules of its first instance open what they allow), then pauses it without memory (`POST /sandboxes/{id}/pause` `{memory: false}`); the file system handle is E2B's sandbox id. |
| `create` (instance) | `POST /v2/sandboxes/{id}/connect` `{timeout}` on the file system's sandbox (resumed; a 409 while another resume is in flight is retried); the instance handle carries the same id. E2B's 404 → `FileSystemGoneError` (the files are lost, never replaced by an empty sandbox); other failures, a bare 404 included, are ordinary errors. `image` and `limits` are ignored: they were fixed at `createFileSystem`. It then puts the instance's baseline `rules` in force (the network, below) |
| `resume` | `POST /v2/sandboxes/{id}/connect` (a paused one is resumed, and a running one gets its timeout pushed back); 404 → `gone`; the `rules` it receives are put in force on the resumed VM, never an older network than the latest rules |
| `suspend`, `destroy` (instance) | `POST /sandboxes/{id}/pause` `{memory: false}` (the SDK's `mode: "filesystem"`): every process ends, the files stay, like the Docker plugin stopping or removing its container; a missing one (404) or an already paused one (409) also counts as success |
| `destroyByName` | Lists running sandboxes by the metadata name and pauses each without memory (files kept) |
| `destroyFileSystem` / `destroyFileSystemByName` | `DELETE /sandboxes/{id}` (a missing one also counts as success); by name it first lists by metadata (running and paused), and verifies the trusted binding before removal |
| Inactivity destruction | Nothing to do on E2B's side (the sandbox is already paused) |
| Concurrent use | envd runs each `process.Start` independently, so the sessions of one device (and their sub-agents) run commands and file operations in its sandbox at the same time. Each exec's control file carries the command's tag (`/tmp/.capybara-exec-<tag>-<uuid>`, UUIDv7); `kill({ tags })` rejects any non-UUIDv7 tag before accessing history or retiring a VM. It accepts old UUIDv7 stop receipts and runs a script as the sandbox user that kills only the commands of the given tags and returns durable cancellation acknowledgements for those proven stopped. Concurrent `connect` calls are idempotent (a running sandbox only gets its timeout extended); a 409 answered while another call's resume is in flight is retried briefly (5 × 500 ms; to be confirmed on real E2B, see `test/live`). Uploads use UUID names in the staging directory. A verified survivor requires a cold restart of the running VM, ending sibling commands too |
| `exec` / file operations | First connect (a paused one is resumed, which is the contract's "auto-start"; the envd access token is fetched. **If no token can be obtained it does not connect and sends no request without a token; it reports `SandboxGoneError` (`resume` returns `gone`), and the kernel tries a new instance once, but `create` reconnects the same E2B sandbox and fails the same way, so the device stays unusable until its files are reset
or the device is recreated**; the timeout is pushed to at least "command timeout + 120 seconds", and not beyond 24 hours), then calls envd; a connect that returns an E2B-format 404 (`{code: 404, …}`) → `SandboxGoneError`; a bare 404 (a proxy, a misconfigured `apiUrl`), 401 / 5xx / network errors → ordinary errors. pause / delete also treat only an E2B-format 404 as "does not exist" |

- **Timeout**: an E2B sandbox is handled when its timeout (`timeoutSeconds`) expires; this plugin sets `autoPause: true` and `autoPauseMemory: false` when creating a sandbox,
  so on expiry it is **paused** (without memory, like `suspend`) instead of deleted, and files are not lost even when the kernel has no chance to `suspend` (for example the whole kernel is down). Every use pushes it back through connect (it only extends, never shortens).
  Idle hibernation and expiry destruction are handled by the kernel's maintenance tasks. E2B's continuous run limit (24 hours on Pro, 1 hour on Hobby) is recounted after pause / resume.
- **Hobby plan**: the `timeout` of connect / create is at most 1 hour, so the deployment config `timeoutSeconds` must be ≤ 3600, and a single command can actually run at most
  about 1 hour minus 2 minutes; however large the `Bash` `timeout` (in milliseconds) is (capped by `sandbox.limits.maxCommandSeconds`, default 7200 seconds), it will be interrupted by the pause when the sandbox expires.
  On Hobby, set `sandbox.limits.maxCommandSeconds` to below 3480.
- **Retention**: E2B's current documentation says paused sandboxes have no time to live and are never removed by E2B
  ([persistence](https://e2b.dev/docs/sandbox/persistence)); an older beta page said 30 days. Not yet confirmed against the live API (a
  sandbox paused for more than 30 days, see `test/live`). The files live until the device is deleted (`destroyFileSystem`); a paused sandbox
  that is gone nevertheless surfaces as `FileSystemGoneError` from `create` (`gone` from `resume`), and the kernel shows the device's files as
  lost, never a silent empty workspace. Phase 1 has no export to object storage.

## VM hardening (before any sandbox-user command)

E2B's template build ends with a stage of its own, after the image's steps. It adds the account
`user` with an empty password, puts it in `sudo` and adds `user ALL=(ALL:ALL) NOPASSWD: ALL`; root's
empty password and PAM's `nullok` stay. Without more, the sandbox user could run `su user`, then
`sudo`, and become root. So on every connect (create, resume, a running VM, a cold reboot) the
provider first runs a script as root that:

- locks every account with an empty password, root included;
- locks `user`, gives it the shell `/usr/sbin/nologin` and empties the groups `sudo`, `admin` and `wheel`;
- deletes every `NOPASSWD` and `!authenticate` line in `/etc/sudoers` and `/etc/sudoers.d`;
- removes `nullok` from every PAM file.

It then verifies all of that, and also checks:

- no account other than root has uid 0;
- the sandbox and service users are in no supplementary group and have their own primary groups;
- sudoers includes only `/etc/sudoers.d`, has no passwordless rule continued over lines with a
  backslash, and passes `visudo -c` when visudo exists;
- the auth stacks of `su`, `su-l`, `sudo`, `sudo-i` and `common-auth` have no `pam_permit` as
  sufficient, no `pam_wheel trust`, and no `pam_rootok` without the normal stack after it;
- no setuid or setgid file exists outside a fixed allowlist (the image's plus E2B's `sudo`,
  `fusermount3` and `mount.nfs`), and no file has a capability. Both checks cover every mount in
  `/proc/self/mountinfo` that is neither `nosuid` nor a kernel pseudo file system;
- on the first run of a boot, no process of a login account (uid 1000 or more) exists yet.

A VM that fails the check is refused: nothing runs on it as the sandbox user. The template itself
is never changed, only the VM's disk. The template must have no start command. The plugin builds
its template from the image with no steps and no start command, and at boot only root and system
accounts run. The live suite keeps the `su` → `sudo` chain and an envd-without-token probe as
regression checks.

## exec and files

- **exec**: envd's `process.Process/Start` (a server stream of the Connect protocol), run as the `sandbox` user:
  `setsid -w /bin/sh -c <wrapper> … timeout -s KILL <timeout + 5 seconds> /bin/bash -c <command>`; the wrapper first writes the session id to
  `/tmp/.capybara-exec-<uuid>.pid`. `setsid` and `timeout` are looked up on the system PATH (`/usr/sbin:/usr/bin:/sbin:/bin`, root-owned) only, never on
  the command's PATH, whose first entry `/workspace/.cache/npm-global/bin` the sandbox user can write; the command keeps envd's PATH, and every other
  provider-run script (kills, file calls, root writes) gets `PATH` set to the system PATH (#106). The `timeout` inside the sandbox is the backstop: when a kernel replica crashes the timer on the plugin side is gone, disconnecting envd's stream does not end
  the process, and pause then resume would bring the process back; on expiry it kills the process group the command is in.
  On timeout or abort: a kill-processes script runs as the sandbox user, SIGKILLing all processes the command spawned by process group and session (the same as the Docker plugin),
  then every process whose environment carries the command's marker `CAPYBARA_EXEC=<control file>` (set on every exec, so a child that left the
  session with `setsid` or as a daemon is found too; only a process that clears its own environment escapes it), then envd's `SendSignal` by pid serves as a backstop (it only ends the session's first process); it returns only after the kill finishes, and disconnects after a 3-second grace period (disconnecting itself does not
  end the processes in the sandbox).
  The in-sandbox `timeout` path kills the marked processes as well. Real envd ends a command's output stream when the command itself exits, even while
  an escaped child still holds the output (verified on E2B 2026-11-08), so the stream alone cannot show that a kill missed something: the marker scan does.
  **Last resort: reboot the sandbox.** When the kill-processes script did not finish (could not start, for example process count exhausted, timeout, or unreachable),
  marked processes are still there after it, or the output stream still has not ended 3 seconds after the kill: first pause, then `POST /v2/sandboxes/{id}/connect` `{timeout, memory: false}`
  (that is, the SDK `e2b@2.58.0`'s `Sandbox.connect(id, { onResume: "reboot" })`) to cold-start from the disk state: all processes in memory end,
  files such as `/workspace` are kept, writes not flushed before the pause may be lost, and whether things in `/tmp` survive depends on whether they are on disk. A warn log is written;
  the call returns as usual with `timedOut: true` or the abort result. The SDK notes: this requires the control plane to support connect's `memory` field (E2B cloud; self-hosted must be a
  `e2b-dev/runtime` after 2026-08-20), and an older control plane will **ignore the field** and restore the memory snapshot (processes still there), and an
  environment without "restore only the filesystem" enabled will reject the request; in both cases the backstop is ineffective (only logged).
  When a command is ended by a signal we did not send (envd's end event `exited: false`, such as OOM): by shell convention it returns `128 + signal number`
  (when Go's signal name is recognized), and when it is not recognized it returns `exitCode: null, timedOut: false` (the kernel hints "the command did not finish, the result may be incomplete").
  A timeout resolves `timedOut: true, exitCode: null`; an abort after start resolves `exitCode: null, timedOut: false` (with the output collected so far);
  an already aborted call rejects immediately. stdout + stderr together are truncated by `maxOutputBytes` and set `truncated`; when truncating it backs up to a full
  UTF-8 character boundary. envd sends a keepalive event every 50 seconds, so a command with no output for a long time is not disconnected by an intermediate proxy.
- **readFile / stat**: small `head -c` / `stat` scripts run in the sandbox as the sandbox user (permissions and symlinks are resolved as the sandbox user). A missing file → null,
  and readFile on a directory also returns null.
- **Project discovery.** Use `list` and `scan` only within `/workspace`. Paths outside it, including through links, raise `ProjectPathRefusedError` (`device.project_refused`).
  Ordinary `stat` validates the sandbox path shape without that project restriction.
  The sandbox user runs `src/listing.ts`'s Python script with `python3 -I`, a normalized path argument, `PATH=/usr/local/bin:/usr/bin:/bin` and a 30-second timeout.
  `scan` walks breadth-first through at most 500 directories and two levels below the base without following links.
  Abort returns immediately. The script requires Python 3 and `timeout`.
- **writeFile**: envd's upload endpoint opens the target as root and follows symlinks, so writing to the target directly could bypass permissions with something like `/workspace/l -> /etc`.
  So the plugin only transfers the bytes to a root-only staging directory `/opt/capybara/upload/<uuid>` (`/opt/capybara` owned by root, 0700), then runs as root
  `runuser -u sandbox -- sh -c 'mkdir -p …; cat > target' < staging file`: root only opens the staging file, while creating the directory and writing the target are both resolved as the
  sandbox user; the staging file is deleted whether it succeeds or not (when aborted it may remain in the root-only directory and is removed with the sandbox).
- **/skills is read-only**: `/skills` is owned by root (0755) and the sandbox user can only read it. `writeFile("/skills/…")` writes directly as root (`umask 022`,
  file mode 0644); the sandbox user cannot place symlinks in `/skills`, so root's writes cannot be redirected elsewhere.

## Network policy (the rules of a call)

Every call carries its rules (`OperationRules`): the public network (`"open"` or an allowlist), private hosts and write roots (the
whole instance: the device has no owner). **device-e2b does not declare `privateHosts`**: private addresses on this device belong
to E2B's own infrastructure, not to anything of the customer's, so every network policy denies them and nothing is ever asked or
reported (`network.asks` and `network.privateAccess` stay empty). A command that fails and names a private address in its command
line gets the documented text appended to its stderr: "Private addresses on this device belong to its hosting provider's
infrastructure and are not reachable." This plugin enforces the network and never reads any org or device setting. Every network
policy uses **the same template**; the policy changes only the network. cpu / memory / disk stay those of the template (see
"Resources").

How it is applied (the VM's network is E2B's `PUT /sandboxes/{id}/network`, which replaces the whole configuration at once with no
restart):

- **A file system is made closed** (`allow_internet_access: false`): before any rules, nothing is reachable, and a fresh provider
  object on an existing instance never widens what the VM already has.
- **The most recent rules win**, for the whole VM. `create`, `resume`, `ensureService`, every command and every file call
  (`readFile`, `writeFile`, `stat`) read the network the VM applies (`GET /sandboxes/{id}`) and replace it only when it differs from
  the public network of the call's rules. Every allowlist entry passes `validateAllowHost` first (a name, never an IP or a CIDR).
  `list` and `scan` carry no rules and change nothing. A 404 of the update is "gone" only when a following `GET` says the sandbox
  is missing; a sandbox that exists (paused meanwhile) is an ordinary, retryable error and nothing was applied.
- **Narrowing cuts what runs (`narrows`).** E2B documents nothing about connections that are already open when `denyOut` / `allowOut`
  change, and this was not verified live: assume they may survive. So when the new network reaches less than the VM's applied one
  (an unknown applied network, open replaced by an allowlist or none, an allowlist that lost a host or became none), the provider
  **kills first, then updates, then kills again, and only then lets the call go on**: every command of every session, background
  and foreground (the wrappers, and anything that left their session, found by the `CAPYBARA_EXEC` environment marker every
  command carries), and the device service processes (the service user's, as root). The first kill runs while the old network
  still lets the FINs of the killed connections through; the second catches what was started in between. The call's own command
  has not started yet. A pid is never killed on the word of a record: only a process whose command line or environment carries
  the marker is. A widening or an unchanged network kills nothing.
- **Pause and resume.** E2B cannot update the network of a paused sandbox (404, verified 2026-11-08), so the provider **closes the
  network before it pauses** (`suspend`, `destroy`, `destroyByName`; best effort, logged when it fails): a VM that resumes, by us or
  by E2B's own auto-resume after the timeout, has no network until the rules of a call put one in force. Residual window: a VM that
  E2B pauses by itself at the timeout keeps the network it had; it is narrowed (and its processes, which a pause without memory
  ended anyway, are gone) by the first call's `applyRules`, milliseconds after the resume and before that call answers.
- **Ordering across replicas.** Each call records its requested policy digest and a unique id in the database before
  contacting the VM. Even a matching read must check the latest order. A delayed read cannot widen the VM after a
  later narrowing. A writer reserves the instance before an unconditional E2B network update. Other calls receive
  a retryable refusal until that write settles. E2B offers no conditional write. If the writer dies or loses the
  response, the provider leaves the instance unavailable until the outstanding write is reconciled. Clearing that
  record on a timeout could allow a delayed write to reopen the network. After a confirmed narrowing update,
  any interrupted cleanup is owed separately. The next caller repeats that sweep before starting work, even if
  the policy already matches. A crashed cleanup worker's claim expires after its deadline and clock-skew allowance.

E2B's network control ([docs](https://docs.e2b.dev/sandbox/internet-access); the allowlist mapping was verified against the live
API on 2026-11-14, the field names against the `e2b@2.58.0` SDK's `SandboxNetworkConfig` / `SandboxNetworkUpdateConfig`):

| Public network of the rules | Setting when creating the sandbox | Body of the network update |
|---|---|---|
| an allowlist with hosts | (made closed) | `{ allowOut: hosts, denyOut: DENIED }` |
| an empty allowlist | `allow_internet_access: false` | `{ allow_internet_access: false }` |
| `"open"` | (made closed) | `{ allow_internet_access: true, denyOut: OPEN_DENIED }` |

`DENIED` combines `0.0.0.0/0` with the full `OPEN_DENIED` list. A previously applied allowlist missing any of these
ranges is treated as unknown and reapplied before work proceeds.

`OPEN_DENIED` (`OPEN_PUBLIC_DENIED` in `src/e2b-api.ts`) is every IPv4 range the SDK closes in open-public mode, taken from
plugin-sdk's `OPEN_PUBLIC_DENIED_CIDRS` (private, CGNAT, loopback, link-local and metadata including `168.63.129.16`, multicast,
broadcast and the reserved and documentation ranges, `198.18.0.0/15` among them), plus `fc00::/7`, `fe80::/10` and `::1/128`.
`"open"` sends no `allowOut` (E2B's allowed entries take precedence over denied ones). The expanded list is accepted by E2B (live
2026-11-19). `0.0.0.0/8` is not listed: E2B rejects it as an invalid CIDR (live
2026-11-14). A connection to `0.1.2.3` from inside an open VM does not reach a service, but it is not refused by the VM
either: E2B's network layer accepts the TCP connection and closes it without data (`curl: (52) Empty reply from server`, live
2026-11-19); treat `0.0.0.0/8` as a residual next to MMDS. The SDK's IPv6 closed ranges are not sent (E2B rejects `::/0`; the
microVM has no IPv6 route, below). E2B enforces `denyOut` by resolved destination IPv4 (`curl --resolve example.com:80:10.0.0.1`
is refused, verified live 2026-11-14), so a public name that resolves to a private address is refused too.

**Design §6.5, [plugins#521](https://github.com/capybara-hq/plugins/issues/521)** — metadata service reachable, returns 401 without a token; full isolation not claimed.

The sandbox's own Firecracker metadata endpoint is accessible even with public egress closed.
The conformance test records this separately from passes and skips. Only an unauthenticated
401 with an empty body matches the expected residual. Fail on any other status or any data.
Never request credentials or log response data. Choose Docker if metadata must be blocked.

E2B's allowlist ([docs](https://docs.e2b.dev/sandbox/internet-access), verified 2026-10-21):

- Per-domain filtering applies only to **HTTP on port 80 (by the Host header) and TLS on port 443 (by SNI)**; other ports are filtered
  only by IP / CIDR, and with only domains in the allowlist they are always blocked. UDP (QUIC / HTTP3) does not support per-domain
  filtering.
- When a domain allowlist is used, E2B automatically allows **all traffic** to `8.8.8.8`, not only DNS on port 53, and adding
  `8.8.8.8/32` to `denyOut` does not remove it (E2B documents this). The DNS queries themselves can be used to exfiltrate small
  amounts of data. E2B's `dnsServers` setting (up to 10 IPv4 addresses, or an empty list) is the only documented control; it has an
  effect only when a domain is in `allowOut`.
- **The per-domain allowlist is not a destination-IP control.** Domain matching inspects only the Host header on port 80 and the
  SNI on 443; it does not check the destination IP. A live check (2026-11-14) showed that an allowed Host / SNI aimed at a
  *private* IP is refused (the `denyOut` list wins), but the same Host / SNI aimed at any *public* IP is accepted: `curl --resolve
  example.com:80:1.1.1.1` works. So an allowed name reaches any public IP on 80 / 443, and the plugin cannot resolve-and-pin the
  destination the way the Docker egress proxy does. Only the destinations in `DENIED` are refused. The sandbox's metadata endpoint
  is reachable regardless of the policy (see above).
- **IPv6**: `DENIED` covers IPv6 loopback (`::1/128`), link-local (`fe80::/10`) and unique-local (`fc00::/7`) as well as all IPv4.
  E2B rejects `::/0` as an invalid denied CIDR (live 2026-11-14), so public IPv6 is not denied by CIDR; it is unreachable anyway
  because the microVM has no global IPv6 address or route: `ip -6 addr` shows only `::1/128` and a link-local address, and a
  control sandbox without the IPv6 deny list could not reach public IPv6 either (verified live 2026-11-14). If E2B ever gives the
  microVM public IPv6, this list does not cover it.
- Other sites on the same CDN / object storage may also be allowed along with it (the E2B docs say this too).
- **For self-hosted E2B, network isolation is the operator's responsibility**: intranet services and cloud metadata addresses
  (169.254.169.254 and so on) that the sandbox node can reach must be blocked at E2B's node / network layer; this plugin cannot do it
  for you.
- If an egress that "checks the destination IP after resolving" is wanted later, E2B's `network.egressProxy` can be used (SOCKS5, see
  SDK 2.58 `buildEgressProxyBody`): it sends all sandbox egress to our own proxy (for example the same checks as the Docker plugin's
  egress proxy); this plugin does not use it yet.
- A rejected TCP connection may look "connected" inside the sandbox; you only know it was rejected from the application layer (HTTP
  status, TLS handshake).
- `*.example.com` matches subdomains (same as the Docker plugin, not including `example.com` itself).
- For self-hosted E2B that does not support per-domain filtering, set `domainAllowlist: false`: an allowlist degrades to no network with
  a warning (it never silently opens up).
- **The allowlist cannot stop data sent to allowlisted hosts** (the same as the Docker version): `git push` to github.com and publishing
  to npm / PyPI are within the allowlist, and attachments in a conversation and data the agent has read can leak this way. Orgs that
  handle sensitive data should set `sandboxToolPolicy` to `ask` in the org settings, and / or set the org's network to an empty
  allowlist (no network at all).

**Command time limit**: a single command runs at most `sandbox.limits.maxCommandSeconds`, and no more than the time left in the run it belongs to (`runtime.maxRunSeconds`,
default 900 seconds, Ruling M20); to run long commands, raise `runtime.maxRunSeconds` to at least `maxCommandSeconds`.

## Device services and streams

`ensureService` / `stopService` / `serviceStatus` / `serviceRequest` / `openStream` (core's browser use design §5–6), the same
as device-docker's (README "Device services and streams" there; `src/services.ts` is that plugin's file byte for byte), over envd:

- **Isolation (plugins#210)**: the manager, every service and the relay run as `capybara-svc` (uid / gid 1100: not 1001, which
  E2B gives its own `user`), never the sandbox user, as on device-docker. Before every normal ensure the provider, as root, makes
  that user on a VM whose template predates it, and makes `/var/lib/capybara/svc` and `/run/capybara-svc` that user's (0700); a
  state root left from before (the sandbox user's: readable by agent commands) is removed, so a person logs in again once. An
  `ifRunning` ensure, status or stop on such a VM answers stopped. Verified live (2026-11-25, `test/services.test.ts`): an agent
  command can neither read the state, list the roots, connect to the socket nor signal or inspect the process.
- **Browser (plugins#209)**: a template built from the published image has the pinned Chromium in `/opt/capybara-browsers`
  (read only); a VM from an older template has none, and the browser refuses to start there (never installing where it could
  rewrite itself) with an answer asking the person to delete the device and create it again. The setup also kills the
  services the sandbox user ran before isolation.
- **Process**: the service manager (`python3 -I`) runs as `capybara-svc` through `process.Process/Start`, the request on
  stdin (`SendInput`). It forks `node <stateDir>/<entry> <args>` into its own session; envd keeps it running after the manager's
  stream ended (verified live 2026-11-24). A normal ensure connects (resumes) a paused VM; an `ifRunning` ensure, `serviceStatus`,
  `stopService`, requests and streams never resume one (a paused VM answers stopped / not running: pausing without memory ended
  every process).
- **State directory**: `/var/lib/capybara/svc/<id>` on the VM's disk (the device's file system, so it goes with a files reset),
  outside the workspace (no project, Glob / Grep, share or delivery reaches it). The template from the published image has the
  directory; a VM made from an older template gets it on the first normal ensure (see Isolation). Runtime files under
  `/run/capybara-svc/<id>/` (a tmpfs on E2B VMs), so a pid record counts only while its process runs with the
  recorded start time on the recorded boot (a cold start after a pause changes the boot id). The service's code stays in its
  state directory (no separate `codeDir`: agent commands cannot reach it, and a start re-hashes it); files a newer version no longer ships stay there until
  the service removes them or the device's files are reset.
- **Files, digest first**: a start sends the files' digest (sha256 over the files in path order: path, NUL, byte length, NUL,
  bytes) and their paths, never the files; the manager starts from the files in the state directory when its `.files-digest`
  record matches and the files there still hash to it, and otherwise answers "files needed", after which the provider sends the
  files (checked against the digest, written, the record replaced by a temp file and rename). A restart of an unchanged service
  therefore moves no file bytes. The service's environment also names the device's workspace root
  (`CAPYBARA_SERVICE_WORKSPACE=/workspace`).
- **Network**: the VM's (E2B applies the egress rules to the whole VM; the rules of every call replace them in place), so an `ifRunning`
  ensure after an allowlist change has nothing to re-apply.
- **Requests and streams**: the relay runs inline (`node --input-type=module -e <SOCKET_RELAY_SOURCE> <socket>`), an envd process
  with stdin kept open; each message is one `SendInput` call (sent in order), the service's messages arrive on its stdout.
  Closing kills the relay by pid (`SendSignal`; cutting envd's stream does not end a process); a relay closed before envd named it
  keeps its stream up to 15 s until the pid arrives, and `stopService` kills any relay still connected to the service. envd's
  stream cannot be paused, so a stream whose reader leaves 24 MiB of messages unread is closed ("the viewer fell behind; reopen
  the view"). Opening a stream extends the VM's timeout to at least an hour (the kernel's idle suspension still pauses it); a
  request does not extend it.
- **Residual (relay)**: a relay is killed by pid when its stream closes. A kernel replica that dies mid-stream never sends that
  kill, and envd keeps a process whose stream ended, so its relay stays connected to the service (idle, holding one connection)
  until `stopService`, a pause or the VM's end; the relay has no idle timeout of its own (a keepalive would have to pass through
  the service protocol).

## Tagged commands

Every command carries a UUIDv7 tag (checked against the provider clock, one per command, never reused on a device). `exec` runs it through envd as the
sandbox user in the exec wrapper (`setsid`, the in-sandbox `timeout` a few seconds after `timeoutMs`, a control path
`/tmp/.capybara-exec-<tag>-<uuid>`, an environment marker that finds processes which left the session). The microVM is the sandbox.

- **Command history requires database access.** Review `instances`, `commands` and `stop_receipts` on upgrade. They store
  endpoint and request digests, VM id, kernel device name, org when available, tag, times, launch and stop state.
  Command text and output stay out of the database. Short row locks order admission, cancellation and network changes.
- **Upgrade and retained files.** A VM without a visible binding cannot be deleted or adopted from metadata.
  An authorized handle first reserves a retirement record. A binding hidden by row-level security prevents this
  reservation. A running legacy VM is paused without memory. Only a kernel-authorized create can rebuild it on
  the same files, cold-connecting an already paused VM to discard any memory snapshot. Until then, a request to
  destroy that legacy snapshot reports `DeviceReplacementRequiredError` and all stop obligations remain open.
  The device stays unavailable if that stop cannot be verified. After rebuilding, allow two minutes for command clock skew and retry. The provider
  refuses earlier tags, including the boundary millisecond, even after restart. Keep the API endpoint stable. Changing
  domains, aliases or endpoint paths changes the binding identity and can require this restart.
- **Launch and status.** An admitted command remains unresolved until launch or cancellation. The background supervisor
  writes and syncs a launch receipt after starting the wrapper. A retry can recover this receipt after a lost reply.
  A start marker without a receipt never authorizes another launch or a successful acknowledgement. A paused VM stays
  paused on status and tail reads. An outstanding admission reads `running`, and an ended command without an exit
  record reads `exited` with an unknown exit code.
- **Background deadlines.** The VM supervisor uses a monotonic clock and adopts descendants on Linux
  (`PR_SET_CHILD_SUBREAPER`). A confirmed deadline kill records `timedOut: true` and a null exit code
  unless a cancellation barrier is present. Commands that exit 124 or 137 keep those codes. The
  in-sandbox `timeout` command retains its five seconds of extra grace as a backup. Its exit code
  alone cannot establish a timeout.
- **Retention.** The VM keeps command markers, exit records, supervisor pids and stream-tagged output under
  `/var/lib/capybara/bg`. The newest 64 finished spools plus all managed spools with a future retention deadline survive
  pruning. Managed commands write the complete combined stream to the supplied output path. The `maxOutputBytes`
  cap applies only to the tail spool. An expired retention deadline prevents a new launch. File-system-only pauses preserve both copies. Tail reads use combined byte
  offsets and avoid splitting UTF-8 characters.
- **Database pruning.** New admissions remove batches of up to 256 terminal records older than seven days after advancing
  a durable watermark through their issue times. Pending work and future retention deadlines take priority. An absent
  tag at or below that watermark reads `too_old` and cannot start. Eviction alone never proves that a command stopped.
  Pruning preserves a separate receipt for each confirmed stop until its VM binding is removed.
- **Cancellation.** `kill` persists stop requests before touching the VM. Even while paused, the provider
  records unseen tags transactionally before returning them in `stopped` and repeats the acknowledgement on retry.
  Cancellation never resumes a paused VM. Live tags remain pending until their processes are gone.
  Resume must settle pending stops before admitting work or streams.
  On resume, root-owned barriers under `/var/lib/capybara/stops` are synced before sweeping matching processes,
  including detached workers carrying the command marker. A verified survivor on a running VM requires a cold restart
  that also ends unrelated work. A failed sweep leaves cancellation pending. Confirmed deletion settles all stops.

- **Trust domain.** Commands can inspect or change their own output and exit records. The SQL records and root-owned stop barriers stay outside the sandbox user’s control. That only
  misattributes its own device's tags (a wrong exit code, a missing marker); it never widens the network, which is E2B's.
- Directory-scoped program and file writes and `outsideSandbox` are refused with `SandboxScopeDeniedError`.

## Resources (`limits.cpu` / `memoryMb` / `diskMb`)

E2B's CPU and memory are fixed **when the template is built** (`cpuCount` / `memoryMB` of `Template.build`) and cannot be specified per sandbox at creation; disk size is decided by
E2B's plan / template. So for `limits` cpu / memoryMb / diskMb this plugin only validates them (at `createFileSystem`) and **does not apply them per sandbox**: the template it builds
itself has the kernel defaults of 1 core / 2048 MB; for another spec build your own template (the example above) and set `template`. The sandbox CPU / memory overrides the super admin sets for an org in the admin console
(deployment setting `sandboxLimitOverrides`) likewise **have no effect on this plugin**: to give some orgs a bigger spec, the only way is to switch to a different deployment
(or template).

## Client

It does not use the official `e2b` SDK and instead has a minimal hand-written client (`src/e2b-api.ts`, the global `fetch`, no third-party dependencies):

- Every request carries the caller's AbortSignal directly, so abort semantics are controllable (the command stream is disconnected by the plugin itself: kill the process first, then disconnect);
- The official SDK reads process environment variables such as `E2B_API_KEY` / `E2B_DOMAIN` / `E2B_SANDBOX_URL` / `E2B_DEBUG` and caches a connection pool at module level
  (the multi-replica discipline does not allow module-level mutable state in a plugin), and it also brings undici, Connect, protobuf and a string of other dependencies;
- It uses only 10 control plane endpoints (4 of them for the template build) and 3 envd endpoints, with the protocol following the SDK `e2b@2.58.0` implementation (listed in the header comment of `src/e2b-api.ts`).

Protocol sources (verified 2026-10-21): `dist/index.mjs` of `e2b@2.58.0`; the E2B docs
[internet-access](https://docs.e2b.dev/sandbox/internet-access), [persistence](https://docs.e2b.dev/sandbox/persistence),
[sandbox lifecycle](https://docs.e2b.dev/sandbox), [template quickstart](https://docs.e2b.dev/template/quickstart),
[template migration (fromDockerfile)](https://docs.e2b.dev/template/migration-v2); the envd source
[upload.go](https://github.com/e2b-dev/infra/blob/main/packages/envd/internal/api/upload.go).

## Test-only options

The third parameter of `createE2BSandbox(config, { log }, testOptions)` can be passed only by code that calls it directly; the plugin config cannot set it:

- `envdUrl`: the envd address is changed to this (routed by the `E2b-Sandbox-Id` request header), instead of being assembled from the sandbox id and domain.
- `listPath`: the PATH `list` / `scan` run with (the fake E2B runs commands on the test machine).
- `hardening`: the system root and trusted owner the VM hardening edits and checks instead of `/` and root (the fake E2B runs commands on the test machine).
- `loseBackgroundAck(taskId)`: drops a background start's acknowledgement as if the transport lost
  it (the live lost-acknowledgement test).
- `backgroundStartCommand(taskId, cmd)`: replaces the real `bg-start` command of a background start.

## Tests

- `test/device-e2b.test.ts`: against `startFakeE2B` from `@capybara-hq/testing` (control plane API + envd, Connect stream protocol,
  commands really run in a local temp directory; `test/fake-e2b-proxy.ts` adds the `GET /sandboxes/{id}` and
  `PUT /sandboxes/{id}/network` routes the fake lacks), covering each method, error mapping (404 → gone, 401 / 5xx → ordinary errors),
  abort, kill by tag on timeout, file reads and writes and the way `/skills` is written, the rules of a call (a file system made closed,
  the baseline of `create`, an allowlist and `open` with `OPEN_DENIED`, the most recent rules winning both ways, `resume`, an
  allowlist degrading to none without domain allowlists, `private addresses are refused without an ask`), and the reboot backstop when
  killing fails / the output stream does not end; file systems and instances (files survive destroy and recreate, connect 404 →
  `FileSystemGoneError`, pause drops memory, cleanup by name), and the template auto-build.
- `test/background-script.test.ts`: the background supervisor and its readers run for real with python3 (the framed spool, the exit
  record, windows split by stream and never inside a UTF-8 character, the cap, the `.ran` marker).
- `test/live/permission-scopes.live.test.ts`: real E2B (same switches as below): `runDeviceProviderConformance` (from
  `@capybara-hq/testing`) on the actual provider, and a private address refused with the documented text and no ask.
- `test/live`: real E2B, run only when `CAPYBARA_TEST_E2B_API_KEY` is set (optionally `CAPYBARA_TEST_E2B_TEMPLATE`, unset to exercise the auto-build,
  and `CAPYBARA_TEST_E2B_API_URL` / `CAPYBARA_TEST_E2B_DOMAIN`), otherwise skipped: the template, the file system created paused, the sandbox user, files, `/skills` read-only (including a write through a symlink being
  rejected), the network allowlist, `open` (a public host reachable, private / loopback / CGNAT / link-local destinations
  refused, at create and by the next call's rules), the metadata endpoint staying reachable under every policy (the documented residual), output truncation, kill on timeout (including nohup child processes), abort, long periods with no output, a
  child process that escaped the session being killed by its environment marker,
  files surviving instance destroy, `destroyFileSystem` → `FileSystemGoneError`. The file header lists the "assumptions that can only be confirmed on real E2B"; check them one by one on the first run.

## Icon

`icon.svg`: the E2B symbol (owner: E2B), downloaded on 2026-11-08 from the E2B brand page, https://e2b.dev/brand
(e2b-symbol-fire-orange-s.svg). It is a trademark of its owner, used only to identify the service
this plugin connects to; the plugin is not affiliated with or endorsed by the owner. The artwork is
unchanged except for removing editor metadata and setting a square viewBox.

The live conformance job needs a public HTTP streaming endpoint in
`CAPYBARA_TEST_E2B_HELD_URL`. Forward it to 127.0.0.1 on `CAPYBARA_TEST_E2B_HELD_PORT` on the test
machine. Preserve the query string, flush responses immediately and propagate disconnects. The
listener reports heartbeats only. An enabled live job fails without this control. The MMDS check
uses only the unauthenticated status and body length. The expected empty 401 is a documented
exception under design §6.5 and provides no evidence of isolation from MMDS.
