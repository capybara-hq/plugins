# @capybara-hq/plugin-device-local

## 0.1.0-rc.35

### Patch Changes

- a251335: Show the device provider as “Personal computer” in English and “个人电脑” in Chinese. Use the same names in the connection guides.

## 0.1.0-rc.34

### Patch Changes

- d78ab36: Deliver large service files in acknowledged frames on the original device connection. Use capybara-device 0.1.0-rc.79 or later for multi-frame uploads.

## 0.1.0-rc.33

### Patch Changes

- b40a02b: Register the device provider during isolated setup without reading `ctx.dialIn` or
  `ctx.devices`. In-process operations access these capabilities when they run.

## 0.1.0-rc.32

### Minor Changes

- 4d68544: Require capybara-device protocol 10 and forward the kernel's automatic or one-time command authority. Reject stale stop receipts after a connection change. Upgrade the device program and confirm access again before running work.

## 0.1.0-rc.31

### Minor Changes

- 5c55866: Use device-provider@2 and capybara-device protocol 9. Relay per-operation rules, command cancellation receipts, deadline controls and host service placements. Update the connected computer and deployment together.
- 5c55866: Relay kernel-issued service network leases, exact receipts and scoped request routes to the enrolled device.

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.30

### Minor Changes

- 671d639: Upgrade to device protocol 8. Update capybara-device on each computer to connect.
  The provider relays signed approvals for operations and services, delivers recorded
  statements and revocations, and accepts pinned key reports and signature refusals.
  A key change while offline now updates the device report on reconnect. Malformed
  service replies no longer count as successful stops or requests.

## 0.1.0-rc.29

### Patch Changes

- 1421204: Relay pending host approval and future consent refusal reasons from newer capybara-device clients.

## 0.1.0-rc.28

### Patch Changes

- bf8d565: Accept background merge results from capybara-device in status and stop answers.

## 0.1.0-rc.27

### Patch Changes

- 0e24e2b: BREAKING: device protocol 7 (`capybara-device/7`); protocol 6 machines are no longer read, so every
  computer signs in again with a capybara-device that speaks protocol 7. Every operation carries the
  kernel's operation rules (`scope.rules`) to the machine unchanged, instead of limits and a project
  reach. The hello's machine consent is stored and a `consent` event updates it (both reported
  through `ctx.devices.reportChanged`); the owner ceiling report, the project reach proof, the shared
  project directories and loopback ports are gone. The report describes what a device with an owner
  may do and the owner's consent, with no change hint; running outside the sandbox is supported
  unless the owner chose never. A machine's `consent_needed` answer to a host start becomes
  `host_consent_missing` naming what the owner runs on the computer (`prompts allow <id>`,
  `services enable`, `services revoke`). Migration `0010_device_protocol_7_expand` locks both tables,
  deletes the protocol 6 rows, adds a nullable `connections.consent` and lets `connections.mode` be
  null; the protocol 6 columns stay, unread and unwritten, until the phase 2 release drops them and
  requires the consent.

## 0.1.0-rc.26

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.25

### Patch Changes

- 91d2f1f: Declare inline bilingual permission purposes for the device provider, dial-in protocol, and database tables.

## 0.1.0-rc.24

### Patch Changes

- 9e196c8: Backfill and require Device Local binding ownership. Enable and force RLS on connections and
  bindings after verifying the policy inventory. Deploy the authenticated first-hello release
  and the owned-binding writer, drain older gateways and workers, and resolve orphan bindings
  before upgrading to this release.

## 0.1.0-rc.23

### Patch Changes

- 3e51c7f: Record the organization on Device Local bindings using the authenticated connection. Install
  the binding row security policy with enforcement off while old binding writers drain.
- 82a1f6f: Forward host device services: `ensureService` sends `host: true` (no `env`, no project reach) to a
  machine that announced `hostServices` (any other gets a `DeviceAccessError` `capability_missing`),
  a `consent_needed` answer becomes a `DeviceAccessError` `host_consent_missing`, and host service
  events reach the kernel through `ctx.devices.serviceEvent`, acknowledged to the machine only once
  stored. A stored connection keeps every feature the protocol defines (`hostServices` was dropped
  when the row was read back, so every host start was refused as `capability_missing`), and the
  package depends on the SDK prerelease that has these calls (`^0.1.0-rc.101`). The e2e test
  runs capybara-device 0.1.0-rc.57 by default.

## 0.1.0-rc.22

### Patch Changes

- 05f513c: Bind the first device connection to the authenticated organization and refuse conflicting ownership.

## 0.1.0-rc.21

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.20

### Patch Changes

- c0a2e4e: Add dark PostgreSQL tenant policies to the existing tables with an organization ID.

## 0.1.0-rc.19

### Patch Changes

- d4c1961: Fence a negotiated device generation when its response frame is malformed.

## 0.1.0-rc.18

### Patch Changes

- 86d3a45: Forward negotiated project reach ceilings and require the device to acknowledge the exact ceiling and generation before admitting more work.

## 0.1.0-rc.17

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.16

### Patch Changes

- 230633d: Remove the release-candidate retirement proof RPC and feature flag from the local device provider. Keep generation binding and exact managed operations on the current device protocol.

## 0.1.0-rc.15

### Patch Changes

- 4450f24: Relay exact retirement proof queries to compatible connected machines so device owners can recover a quarantined local device when proof is available.

## 0.1.0-rc.14

### Minor Changes

- bf4486b: Loopback port grants: a machine whose capybara-device announces the `loopbackPorts` hello feature
  (macOS, OS mode) reports `network.loopbackPorts` in its permission support while a call may run
  outside the sandbox there, and receives the granted ports in `service.ensure`. An OS-mode macOS
  machine on an older capybara-device reports `limitedBy.loopbackPorts: "device-update"`; other
  machines never get the key and behave as before.

## 0.1.0-rc.13

### Patch Changes

- 9d7e8c2: Device service file digests are computed with the SDK's `deviceServiceFilesDigest` instead of the
  package's own copy of the algorithm (the same bytes, so no running service restarts or rolls).

## 0.1.0-rc.12

### Patch Changes

- 2c090d8: A service's status passes on the machine's `filesDigest` (the files a running service was started
  from), so a kernel with capybara-hq/core#875 restarts a service whose extension was upgraded.
  Harmless with an older kernel or capybara-device (the field is ignored or absent).

## 0.1.0-rc.11

### Patch Changes

- 978a402: `resume` answers `gone` at once, without any machine round trip, when the machine's hello did not
  attest the instance's binding: its program restarted unbound, typically after an upgrade to
  another runtime. The kernel then recreates the instance right away instead of first sending the
  machine a `create` and a `bindInstance` that can only end in `gone`.
- 8eed389: Device services run as their own user (plugins#210): device-docker and device-e2b start the service manager, every service and
  the socket relay as `capybara-svc` (uid 1100), with its state under `/var/lib/capybara/svc` and its sockets under
  `/run/capybara-svc`, both private to that user, so agent commands (the sandbox user) can neither read a browser profile nor reach a
  service's socket or process. Services are keyed by their id `<extension>.<name>` (core#817). The sandbox image ships the browser
  plugin's pinned Chromium (full build) read only in `/opt/capybara-browsers` (plugins#209); device-docker moves service state to a
  new `<name>-services` volume and removes the old `-svc` one; device-e2b prepares the user on VMs from older templates.
  device-docker recreates (answers `gone` on resume for) instances made before isolated services; device-e2b kills the old services
  on VMs from older templates; device-local answers a machine older than service ids with "update capybara-device".

## 0.1.0-rc.10

### Patch Changes

- 1b49dd8: device-local implements `update`: a widened network (the browser panel's 允许) is stored with the
  instance generation, fenced by the kernel's token, and the next service ensure sends it, so the
  machine restarts a running browser with the new network instead of the kernel recreating the
  instance and stopping every service. A narrowing still recreates.

## 0.1.0-rc.9

### Patch Changes

- e13edb3: Serve device services and streams: `ensureService`, `stopService`, `serviceStatus`, `serviceRequest` and `openStream` forward to the connected machine over the dial-in channel. A status keeps the machine's `codeDir`; an `ifRunning` ensure sends only the service name and is never retried with files; files are encoded only when the machine asks for them and refused with an actionable error when they exceed the connection's frame capacity.

## 0.1.0-rc.8

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.7

### Patch Changes

- ec94f5e: Device report limit values are English and Chinese text (`DeviceReportLimit.value` is
  `DeviceText` in `@capybara-hq/plugin-sdk`): device-local's limit lines read in the UI language
  and its shared directories line counts the rest as "+N more" / "；另有 N 个"; device-docker's sizes
  carry English only. device-e2b reports no limit lines and is released against the same SDK.
  
  These plugins need a kernel whose `@capybara-hq/plugin-sdk` carries `DeviceText` limit values
  (the release of core#707): an older kernel refuses their reports (string values expected), and an
  older plugin's report is refused by the newer kernel.

## 0.1.0-rc.6

### Patch Changes

- 19123cd: Device reports say how to change the device's limits (`changeHint`): device-local names the
  computer's owner and the `capybara-device ceiling set -c <device id> …` command on that computer;
  device-docker and device-e2b name the super admin's settings and the device's network setting.
  device-local's permission support names the owner (`limitedBy`) for a crossing the owner's
  ceiling keeps closed, so refusals name the owner's limit instead of the provider's, and its
  description says the owner keeps every call in the sandbox instead of "never runs outside".

## 0.1.0-rc.5

### Patch Changes

- 8bd45b9: The connect guide's step 3 names the device: `capybara-device service install -c <device id>`
  (the command `login` prints; it also starts the service) instead of a bare `service install` and
  `service start`, which fail once the computer has a second connection. The `ceiling` commands in
  the guide carry `-c <device id>` too.
  
  The guide is the terminal steps only: the desktop app no longer connects local devices, so the
  `connect-this-machine` shell action and the sentences about the app are gone.

## 0.1.0-rc.4

### Patch Changes

- 8f87fa1: Keeps the shown shared project directories when a policy event's `sharedProjectRoots` list is
  unreadable (malformed or too long) in an otherwise readable summary, as an unreadable summary
  already did. The "Also used by another connection" line now fits as many whole directories as it
  can, skipping one too long, and counts the rest as a language-neutral ` +N` instead of English
  ` +N more`.

## 0.1.0-rc.3

### Patch Changes

- 1506892: Shows the project directories shared on the machine: the device report lists "Also used by another
  connection on this computer" with the directories the machine reports as `sharedProjectRoots` in
  its policy summary (only those the owner listed for this connection, never naming the other
  connection). A change tells the kernel once and keeps the report revision, so it never moves the
  device authority epoch. Needs plugin-sdk 0.1.0-rc.58.

## 0.1.0-rc.2

### Minor Changes

- 08f8fab: Project reach machine|paths|workspace and refusals; device protocol 6: the report describes and
  lists the connection's project reach, and a machine's `project_refused` outcome becomes
  `ProjectPathRefusedError` with fixed English and Chinese text for its code, never the machine's
  message.

## 0.1.0-rc.1

### Minor Changes

- 740714e: New plugin: the local device as a `device-provider@1` over the kernel's dial-in channel
  (`permissions.dialIn` `capybara-device/5`, needs `@capybara-hq/plugin-sdk` `^0.1.0-rc.56` and kernel
  rc.71). A computer signs in with `capybara-device` and serves one device; every operation is a
  protocol 5 body relayed through `ctx.dialIn`, sized by the connection's negotiated frame capacity.
  Hello, owner report, report revision and permission support come from the plugin's own rows
  (`plugin_device_local`); the connection guide (`device-connection`) tells members how to connect.
  Local devices from before stay bound to `@local`: delete and reconnect them.
