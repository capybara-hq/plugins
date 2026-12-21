# Docker devices

This revision requires the kernel Docker transport and its matching device-engine guard.
The plugin registers `device-provider@2`, reports static device information and keeps both
machine consent switches off. The kernel handles lifecycle, commands, files and network
policy. Direct calls to the plugin's work methods fail closed. The extension needs no
Docker socket, Engine endpoint or raw network permission.

## Upgrade

Upgrade the kernel, guard, HAProxy configuration and contract v2 images together. Stop old
instances before switching profiles. Remove `endpoint` and `egressProxyImage` from the
extension deployment configuration. Set the proxy route on the kernel via
`sandbox.dockerEngine.url`. Never expose the proxy publicly. Only the guard needs the
Engine socket. See the [host setup guide](guides/docker-host.md).

All settings are platform-only. Isolated admission reads the exported JSON schema.
It does not run the plugin's Zod refinements. The **kernel must validate the effective
settings before opening a route** (core #2312, C5). Passing admission alone gives no
assurance that the transport can safely use a value.

| Field | What isolated admission accepts | Required kernel policy |
| --- | --- | --- |
| `runtime` | `runsc` (default) or `runc` | Require `runsc` under isolation. Only device-only placement may opt into `runc`, which shares the host kernel. |
| `network` | Strings of 5–67 characters, including `capybara`. Default `cap-sandbox`. | Require a device egress bridge name with the `cap-` prefix and a valid lowercase suffix. |
| `sandboxImage` | Optional string of at least 73 characters. Long tag-only references can pass. | Validate the repository and SHA-256 digest and enforce the reviewed image pin. |
| `volumeDriver` | Optional string of 1–128 characters | Omit it or set `local` to use the default local driver without a quota. Other drivers must support the size option. |
| `deniedCidrs` | Up to 64 strings | Validate each IPv4 or IPv6 CIDR before applying the extra denials in all modes. |
| `refuseOpenNetwork` | Boolean, default false | Require allowlists when true. |

The provider supports public host allowlists. Private hosts and host services remain disabled.
Files survive destroying an instance until its file system is deleted.

The descriptor advertises `serviceStatus`, `ensureService`, `stopService`, `serviceRequest`
and `openStream` for sandbox services. The plugin refuses direct calls. The kernel filters
these methods against its own transport capabilities, so older kernels that lack Docker
service support continue to report them as unavailable.

## Image contract v2

The archive includes `images.json`. Its `agentDigest` pins the installed tree including
file contents, paths and modes. This digest is separate from the registry image digests.
The kernel starts `/opt/cap/supervisor` as root and sends a single length-prefixed canonical
JSON frame with `v` and `agentDigest`. The following rows amend the shared contract in §2.4
of the [transport design](https://github.com/capybara-hq/core/blob/main/docs/superpowers/specs/2026-12-19-docker-production-transport-design.md).

| Subcommand | User | Additional frame fields | Result |
| --- | --- | --- | --- |
| `version` | root | Optional `kernelIdentity: true` | Adds `kernelRelease` and `kernelVersion` from `uname(2)` only when requested. |
| `exec <tag>` | root, command dropped to runAs | `runAs, command, cwd, env, timeoutMs, maxOutputBytes, network?, stdin?` | `accepted, pid, startTime, startedAt, bootId, incarnation` |
| `background.start <tag>` | same | as exec plus optional `background` retention | as exec |
| `skills.sync` | root after hardening | `path, bytes` for one file strictly below `/skills/` | `written` byte count |

The shared image implements the sandbox service verbs below. Transport activation still
requires a matching kernel and image pin. These verbs grant no host service capability.

| Subcommand | Behavior |
| --- | --- |
| `service.ensure <tag>` | Verify the reviewed Node spec and file digest, then run as the assigned service user. Replace a different launch only after staging the new code and stopping the old launch and its relays. |
| `service.status`, `service.stop` | Inspect by service name or confirm that its launch has stopped. |
| `service.open <id>` | Bind a fresh UUIDv4 to one launch, allocation generation and incarnation. Connect to its private Unix socket. |
| `service.send <id>`, `service.poll <id>` | Transfer a sequenced chunk of up to 64 KiB. Poll waits at most one second. A zero wait renews the lease without consuming data. |
| `service.close <id>` | Reap the connector and confirm closure. |

Every service frame carries the incarnation from `settle`, including close. Root checks
group separation at harden and owns each 0710 parent and its read-only code. The image
provides 16 private service accounts, `capybara-svc-0` through `capybara-svc-15`. A service
keeps its slot while its state persists, even after stop and across reboot. If all slots
are assigned, use another device. State and socket directories are private to the slot
(0700). HOME is empty and root-owned. Node global module lookup is disabled.

The dropped connector verifies the 0600 socket inode. Root checks the slot uid and launch
ancestry before the handshake. Nonblocking reads and writes buffer one message in each
direction. Root validates connector receipts and supplies the relay identity.

A relay expires after ten seconds without renewal or at the caller's deadline, whichever
comes first. The supervisor limits messages to 8 MiB and enforces the combined byte budget.
Up to 16 relays may run at once. Used ids stay on the incarnation tmpfs in 256 shards of
up to 4096 ids each. Settle retires relays even on retained launches, then recycles the
shards. The host always mints a fresh id. Process cleanup runs before relay teardown,
so a stale socket cannot block a stop.

Both input fields (`stdin` and skill `bytes`) use canonical standard base64 with required
padding. The encoded request must fit within 8 MiB + 64 KiB. Absent stdin selects
`/dev/null`. A present string, including the empty string, selects a pipe. After the verified
drop, the supervisor decodes one bounded block per writable event while draining both
output streams. It wipes each mutable block and closes the pipe. The non-dumpable root
process protects frame buffers, the encoded string and transient immutable decoder output. Early exit and broken pipes are silent. The supervisor never adds
input to argv, environment, process metadata, files, logs, status, tail or result frames.
Commands can disclose their own input through their output.

Mount the same root-owned skills volume read-only at `/skills` and writable at
`/opt/capybara/skills` under the root-only directory `/opt/capybara` (0700).
The supervisor checks both views, rejects traversal and walks components without following
links. A missing private alias fails closed. For `file.write`, `file.commit` and `skills.sync`,
the agent checks the opened descriptor before truncation and refuses multiply linked files.

## Tests

Run `pnpm exec vitest run plugins/device-docker` from the repository root with Docker.
The [isolated workflow](../../.github/workflows/isolated-plugins.yml) exercises packed
registration on the dedicated Linux Engine. Kernel transport tests live in core.

## Icon

`icon.svg`: the Docker mark (owner: Docker, Inc.), downloaded on 2026-11-08 from Docker media resources,
https://www.docker.com/company/newsroom/media-resources/ (Docker-Logos-1.zip,
docker-mark-ocean-blue.svg). It is a trademark of its owner, used only to identify the service this
plugin connects to; the plugin is not affiliated with or endorsed by the owner. The artwork is
unchanged except for removing editor metadata and setting a square viewBox.

## Proxy host rules

Run `pnpm proxy:generate` from the repository root after an SDK upgrade. The proxy
image includes the SDK host rules without the test vectors. The Docker plugin tests
check the generated copy and exercise those vectors through the proxy. Multi-label
public suffix wildcards such as `*.github.io` remain in the policy digest but match
nothing. Other entries and revocations still take effect.
