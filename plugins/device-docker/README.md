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

All extension settings are platform-only. The kernel applies the following settings.

| Field | Behavior |
| --- | --- |
| `runtime` | Defaults to `runsc`. Isolated placement requires it. Device-only placement can explicitly select `runc`, which shares the host kernel. |
| `network` | Shared egress bridge, default `cap-sandbox`. Rename old networks without the required `cap-` prefix before upgrading. |
| `sandboxImage` | Optional offline repository pinned by SHA-256 digest. Tags alone are refused. |
| `volumeDriver` | Optional workspace driver. Disk quotas require support for the size option. |
| `deniedCidrs` | Up to 256 extra IPv4 or IPv6 ranges denied in all network modes. |
| `refuseOpenNetwork` | Require allowlists when true. Defaults to false. |

The provider supports public host allowlists. Private hosts, service management and streams
are unavailable in this revision. Files survive destroying an instance until its file system
is deleted.

## Image contract v2

The archive includes `images.json`. Its `agentDigest` pins the installed tree including
file contents, paths and modes. This digest is separate from the registry image digests.
The kernel starts `/opt/cap/supervisor` as root and sends a single length-prefixed canonical
JSON frame with `v` and `agentDigest`. The following rows amend the shared contract in §2.4
of the [transport design](https://github.com/capybara-hq/core/blob/main/docs/superpowers/specs/2026-12-19-docker-production-transport-design.md).

| Subcommand | User | Additional frame fields | Result |
| --- | --- | --- | --- |
| `exec <tag>` | root, command dropped to runAs | `runAs, command, cwd, env, timeoutMs, maxOutputBytes, network?, stdin?` | `accepted, pid, startTime, startedAt, bootId, incarnation` |
| `background.start <tag>` | same | as exec plus optional `background` retention | as exec |
| `skills.sync` | root after hardening | `path, bytes` for one file strictly below `/skills/` | `written` byte count |

Both input fields (`stdin` and skill `bytes`) use canonical standard base64 with required
padding. The encoded request must fit within 8 MiB + 64 KiB. Absent stdin selects
`/dev/null`. A present string, including the empty string, selects a pipe. After the verified
drop, the supervisor writes while draining both output streams, wipes the decoded buffer
and closes the pipe. Early exit and broken pipes are silent. The supervisor never adds
input to argv, environment, process metadata, files, logs, status, tail or result frames.
Commands can disclose their own input through their output.

Mount the same root-owned skills volume read-only at `/skills` and writable at
`/opt/capybara/skills` under the root-only directory `/opt/capybara` (0700).
The supervisor checks both views, rejects traversal and walks components without following
links. A missing private alias fails closed.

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
