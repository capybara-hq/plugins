---
name: writing-device-providers
description: 'Use when creating or changing a device-provider@2 plugin, its declarations, file system and instance lifecycle, tagged commands, network rules, device services or conformance tests. Covers device-local, device-docker and device-e2b.'
---

# Writing device providers

Register `DEVICE_PROVIDER_EXTENSION_POINT` (`device-provider@2`) in the extension.
This multi, brokered, org-scoped point has one consumer, the kernel. It binds each device
to its provider for life. Conversations and sub-agents on the device share its files and
instance. See [writing extensions](../writing-extensions/SKILL.md) for setup and
[the kernel skill](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-device-providers)
for leases, owner decisions and recovery.

## Contract

Use the published `@capybara-hq/plugin-sdk` types. This checkout resolves `0.1.0-rc.134`.
The npm dependency in each provider's `package.json` is `^0.1.0-rc.134` for device-local
and `^0.1.0-rc.130` for device-docker and device-e2b. All three extensions declare
`sdk: "^0.1.0-rc.130"` in `src/index.ts`. The plugin manifest
(`.capybara-plugin/plugin.json`) carries plugin metadata such as the `device-connection`
setup guide. Keep the guide in English and Chinese.

Set all five booleans in `DeviceProvider.declarations`. The kernel checks them with
`assertDeviceProviderDeclarations`. Both `outsideSandbox` and `hostServices` require
`owner`. Check authorization on each use even when the capability is available.

| Reference | owner | outsideSandbox | privateHosts | egressAllowlist | hostServices |
| --- | --- | --- | --- | --- | --- |
| [device-local](../../../plugins/device-local/README.md) | true | true | true | false | true |
| [device-docker](../../../plugins/device-docker/README.md) | false | false | true | true | false |
| [device-e2b](../../../plugins/device-e2b/README.md) | false | false | false | true | false |

`report({ deviceId, orgId, handle }, signal)` works with a null handle and starts nothing.
Return a human-readable `DeviceReport` with `revision`, `description`, `home`, `limits` and
`reset`. Change the opaque revision whenever the report changes. Validate with
`parseDeviceReport`. The report grants no access. A dial-in provider declares
`permissions.dialIn` and implements `dialIn`. Owner providers implement
`lowerCeiling(device, lower, signal)` for the matching enrollment. Persist reductions,
stop affected work and return the resulting consent. Never raise local limits remotely.

### File systems and instances

The kernel schedules lifecycle work and holds an exclusive lease for transitions.
Providers must persist their own admission, cancellation and fencing records across replicas.
The following tables show call shapes and resolved values. `h` is a `SandboxHandle`.

| Call | Result and obligation |
| --- | --- |
| `createFileSystem({ name, limits, signal })` | Return the same `FileSystemHandle` on retry by name (`cap-device-<deviceId>`). |
| `create({ name, image?, limits, rules, fileSystem, signal, fence })` | Return a `SandboxHandle` attached to the existing files. Throw `FileSystemGoneError` for lost files. Never substitute empty storage. |
| `resume(h, { rules }, signal)` | Return `"resumed"` or `"gone"` for a confirmed missing instance. Preserve files. |
| `suspend(h, signal)` | Stop execution and retain files. |
| `destroy(h, signal, fence)`, `destroyByName(name, signal, fence)` | Remove only the instance. |
| `destroyFileSystem(fs, signal)`, `destroyFileSystemByName(name, signal)` | Remove files on reset or deletion. Verify ownership before removal. |

Suspension and deletion succeed if the resource is already absent. The by-name forms
cover a crash before the kernel recorded a handle. Seed the instance with the creation
fence. Compare and store tokens atomically. Reject a lower token with `StaleFenceError`
before replacing or destroying an instance. Only instance destruction accepts a null
fence for cleanup without a kernel record. Document any backend limitation on conditional
lifecycle writes. Network fencing remains mandatory for allowlist providers.

Docker keeps workspace and skills volumes. Verify their role labels before mounting and
again before start because Docker can create empty volumes for missing mounts. Keep the
sandbox and egress image tags tied to the published device-docker version. Docker and
E2B release together in the fixed changeset group.

E2B keeps the VM as the file system. Create it with internet disabled and automatic
pause without memory. Use a private, team-owned template or build one from the published
image. Connect to the same VM on create and resume. Suspend and instance destruction
pause without memory. Only file system destruction deletes the VM. Verify the trusted
binding even for by-name cleanup. Treat a bare proxy 404, 5xx or transport failure as
an ordinary error. Only a confirmed E2B missing VM establishes loss of the files.

### Work calls and projects

| Call | Resolved value |
| --- | --- |
| `exec(h, req, signal)` | `ExecResult` for `Omit<ExecRequest, "background">` |
| `startBackground(h, req, signal)` | `{ startedAt }` for an `ExecRequest` with `background` |
| `backgroundStatus(h, { tag }, signal)` | `ExecStatus` for foreground or background work |
| `backgroundTail(h, { tag, fromByte, maxBytes }, signal)` | `ExecTail` with a combined byte cursor and separate output streams |
| `kill(h, { tags }, signal)` | `{ killed, stopped }` |
| `readFile(h, { path, maxBytes, rules }, signal)` | `{ data, truncated }` or null for a missing path or directory |
| `writeFile(h, { path, bytes, rules }, signal)` | Create parents and write the bytes. Return void. |
| `stat(h, { path, rules }, signal)` | `{ size, isDir }` or null |

Work calls can run concurrently. Transparently start a stopped instance for command
launches and the three file calls. Make recovery idempotent. Status, tail and kill
never start or resume an instance. A confirmed missing instance raises `SandboxGoneError`
on these calls, with the E2B cancellation exception below.

Implement both optional project methods to offer projects. Neither receives rules.
`list(h, path, { limit, signal })` returns sorted entries and a truncation flag, or null
for a reachable missing path. Reject escapes even through symlinks. A link outside the
reachable area has `isDir: false`. `scan(h, base, { signal })` returns candidates with
`path` and `suggestedName`. Follow the SDK's breadth-first traversal, skip lists and
bounds. Keep the cloud providers' `src/listing.ts` copies identical.

### Tagged commands and cancellation

- Supply command, timeout, combined output byte limit, tag, actor and rules in the request.
  Treat actor information as attribution. Validate lowercase UUIDv7 tags and reject starts
  beyond `CLOCK_SKEW_MS` in the future. Serialize admission with cancellation. Repeating a
  retained background start returns the original ISO timestamp without launching again.
- Keep live records and retain history across suspension. Before evicting completed records,
  durably advance a monotonic watermark through their issue times. Look up retained records
  first. An absent tag at or below the watermark is `too_old` and cannot start again.
  Return `unknown` only with proof it never started. Neither a lost reply nor `too_old`
  proves termination.
- Stop only the requested whole tags and their descendants. Persist cancellation even for
  unseen tags until the watermark covers them. `killed` lists commands stopped this time.
  Return a tag in `stopped` only after it cannot run or start again on this instance.
  Repeat that acknowledgement after a lost reply. The kernel still owes every missing stop.
- On paused E2B persist stops without resuming. Settle pending stops before admitting work
  or streams on recovery. Only confirmed destruction of the entire E2B file system and VM
  lets a missing VM answer with empty `killed` and all requested tags in `stopped`, even on
  retry after restart. A missing binding alone proves nothing.
- Honor abort immediately. After foreground launch, abort kills the process tree and
  returns collected output with `exitCode: null` and `timedOut: false`. Timeout sets
  `timedOut: true`. Enforce duration inside the sandbox even if the replica dies.
  Aborting a background start only ends the wait. Use `kill` to cancel the command.
  Truncate stdout and stderr together at a UTF-8 boundary.

## Limits and network

`SandboxLimits` contains `cpu`, `memoryMb`, `diskMb` and `maxCommandSeconds`.
Enforce the kernel's effective `OperationRules` on create, resume, service ensure,
both command launches and all three rules-bearing file calls.

- **Writes.** Owner devices restrict writes to canonical approved roots, including the
  workspace and temp. Require owner confirmation of the exact project path. Scope extra
  directories to one conversation. Enforce protected paths even under an approved root. Reads remain
  subject to the machine's fixed exclusions. Ownerless devices use `writeRoots: "instance"`
  even with a project. Reject unsupported confinement with `SandboxScopeDeniedError`
  before any effect. Reject `outsideSandbox` on `create`, `resume`, file calls and every
  `ensureService` call, including those for host services.
  Only an authorized owner command may use it, subject to live local consent.
- **Public egress.** `publicNetwork` is `"open"` or `{ allowlist: string[] }`. Validate
  names with `validateAllowHost`. An empty list closes public egress. Keep direct loopback
  inside the sandbox open. An org requiring an allowlist needs an `egressAllowlist` provider.
- **Publication.** Require a nonnegative safe integer token in `create`'s `fence` and
  subsequently in `h.networkFence` on every rules-bearing call for allowlist providers,
  even for open egress. Compare at publication against the durable per-device maximum.
  Install policy and advance the maximum atomically. Reject invalid or missing fences and
  throw `StaleFenceError` for lower tokens. Accept current-generation narrowing. Preserve
  the maximum across restarts and replacement. Failed publication must leave policy and
  maximum unchanged.
- **Recovery and narrowing.** Enforce the baseline before even an entrypoint can connect.
  Never widen on restart. Close disallowed established connections before returning,
  including those of background work and services. Docker starts its proxy closed.
  E2B can end running work when narrowing the VM's network.
- **Private hosts.** Admit only destinations covered by `privateHosts`. Report eligible
  refusals in `network.asks` and actual private use in `network.privateAccess`. The kernel
  handles decisions and revocation. Honor the supplied host or IP literal and any port
  restriction. Never broaden an exact approval to a subnet or another port.
  E2B refuses private destinations without prompting
  or claiming private access. Never turn metadata into an approval request.

## Security

Keep metadata addresses and hostnames closed regardless of grants. On Docker and local,
check literals and every resolved address, then dial the checked numeric address. Deny
link-local, proxy loopback and the host's own addresses even for approved private hosts.
For a remote Docker endpoint, list the Docker host's addresses in `deniedCidrs`.
The plugin can discover them automatically only for a local endpoint.
Keep deployment-denied ranges closed. Document that allowlisted hosts can receive data.

**E2B residual** ([plugins#521](https://github.com/capybara-hq/plugins/issues/521)).
The VM's metadata service remains reachable even with public egress closed. Only an
unauthenticated 401 with an empty body counts as this residual. Record it separately
from passes and skips. Fail on data or any other status. Never request credentials or
log response data.

Keep the Docker socket proxy on an internal network accessible only to the kernel.
Never publish it on a host address or attach sandboxes to that network. Keep the test
HAProxy config byte-identical to core's copy. Run file operations as the sandbox user.
Protect read-only `/skills` against symlink redirection on privileged installs. Resolve
supervisor utilities on a trusted system PATH. Keep provider secrets outside instances,
logs and errors.

## Device services and Browser

Use namespaced service IDs. Implement `ensureService(h, spec, { rules, ifRunning?, placement? }, signal)`,
`stopService` and `serviceRequest` together. Refresh with `ifRunning` without starting
a stopped service. Report `filesDigest` only while running. Check the SDK digest vector,
verify replacement files before stopping the old service and honor the busy roll check.
Host services require an authorized platform plugin, placement and owner consent for
the exact digest. Implement `stopHostService` and `stopTree` with durable fencing and
exact receipts after verified exit.

**[Browser #1427](https://github.com/capybara-hq/core/issues/1427)** stays sandboxed.
Only the approved platform Browser revision can receive private network grants.
Keep private scopes separate by conversation. The local relay validates
`syncServiceNetwork(h, snapshot, signal)` against the live enrollment and checks the
acknowledgement and connection before returning. Forward the trusted `serviceRequest`
route and reject a request mixing it with host admission. `openStream(h, { service }, signal)` carries the
service target. The kernel supplies trusted viewer context. Blocked-host reports and
site approvals grant no network access. Browser loopback needs a live grant for the
exact conversation and port. Direct sandbox loopback does not confer that grant.
Keep private destinations closed on the shared proxy. Use only the approved scope's
credentials and isolated context. Preserve snapshot expiry across relay retries.
A duplicate cannot extend the lease. Require a matching receipt on withdrawal.

## Tests

Run `runDeviceProviderConformance` from `@capybara-hq/testing` for each implementation
and `runDeviceServiceConformance` for services. See the provider suites in
`device-docker/test/permission-scopes.test.ts`, `device-e2b/test/live/permission-scopes.live.test.ts`
and `device-local/test/e2e.test.ts` under `plugins/`.

Cover lost replies, unseen tags, duplicate starts, eviction, paused cancellation and
settlement before work and streams. Exercise stale and equal fences, restart and
replacement, live connection narrowing, metadata, loopback and private host refusal.
Test file retention, missing files, concurrent recovery, abort, output bounds and
project containment. Use Docker's socket proxy fixture and E2B's `startFakeE2B` for
provider-specific tests. Live E2B requires an approved environment and
`CAPYBARA_TEST_E2B_API_KEY`. Record skipped live coverage explicitly.
