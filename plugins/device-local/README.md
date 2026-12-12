# @capybara-hq/plugin-device-local

Devices on people's own computers (`device-provider@1` over the kernel's dial-in channel). A machine
signs in with [`capybara-device`](https://www.npmjs.com/package/@capybara-hq/device) (protocol
`capybara-device/8`, declared as `permissions.dialIn`) and serves one device; every operation of the
device is relayed to it through `ctx.dialIn`, with the operation's rules (`scope.rules`) as the
kernel sent them. The kernel holds the machine's socket, mirrors pinned keys from the
hello and `keys` events, and audits `signature.refused` events. The provider checks the frames
through the SDK and passes signed approvals to the machine for verification. A protocol 7 machine
receives an upgrade instruction on connection.

## How the provider maps the device lifecycle

| Kernel call | On the machine |
|---|---|
| `createFileSystem` / `destroyFileSystem` | Nothing on the machine; `destroyFileSystem` forgets the device's rows. When the device is deleted or the machine logs out, the device's workspace (`~/.capybara/workspace/<device id>`) and its internal directory (`~/.capybara/devices/<device id>`) stay on the computer, and its owner may delete them |
| `create` | `create` (ends the previous generation's background work, answers the directory's roots), then `bindInstance` of a new instance generation; the handle is handed out only once the machine attested the binding |
| `resume` | Needs the machine online. `create` again (ends any background work a suspension could not reach), then the identical `bindInstance`; `gone` when the roots changed (a new login into another directory) or the machine can no longer hold the generation (its runtime changed) |
| `update` | Nothing on the machine: a widening of the network (every host still allowed) is stored with the generation's binding, new resources included, and answers `updated`; the next `ensureService` sends the network, and the machine restarts a running service started with another. A narrowing or a call without a fence answers `recreate` |
| `suspend` / `destroy` | `create` when the machine is online: the generation's tracked background work ends, files are kept. Never fails while the machine is offline |
| `operation` / `prepare` / `browse` / `background` / `revokeOperation` | The scoped protocol 8 operations, each with its admitted scope |
| `deliverSigned` | Sends a `signed` operation to record a statement (including key changes) or revoke digests and waits for the machine's answer |
| `ensureService` / `serviceRequest` | Relays up to 32 signed approvals unchanged, including when the machine requests the service files |
| raw `exec` / `readFile` / … , `killAll` / `killTagged` | Refused or nothing: a protocol 8 machine runs work only under an admitted operation scope |

**Limits and fencing.** The limits in force are stored with the generation's binding (`create`
stores the kernel's, `update` replaces them on a widening); the kernel keeps the handle as `create`
returned it. `limitsApplyAt` is `instance` (a recreate applies new limits). Fence tokens (device
update fencing): `update` compares the token with the stored one and stores it in one locked PG
transaction, refusing a lower one with `StaleFenceError` and writing nothing; a `recreate` answer
still raises the stored token. `create` and `destroy` read the stored token first and refuse a
lower one before they ask the machine; that read and the machine call are not one atomic step, so
a newer holder's token stored in between is not seen by them (a narrow window: the kernel's own
fenced write for the holder precedes each call). `create` compares once more, atomically, when it
commits the new binding, so a stale holder never installs a generation. A `create` without a fence
(an older kernel) compares nothing and stores 0.

Every operation carries its admitted scope with the operation's rules (`OperationRules`: write
roots, private hosts, the open public network, and `outsideSandbox` for one approved call), sent to
the machine unchanged; the machine applies them inside its fixed rules. A command's private-network
report (`network.asks`, `network.privateAccess`) is passed on as parsed. Host services still get the
network stored with the generation; loopback ports are never sent (a device with an owner reaches
localhost without grants).

Reads, output reads and tails are sized by the connection's negotiated frame capacity
(`ctx.dialIn.capacity`: the smaller of the machine's and the deployment's
`CAPYBARA_DEVICES__DIAL_IN__MAX_FRAME_BYTES`), read before each request; a write that cannot fit
one frame is refused with a hint to write smaller parts. No capacity (no machine holds the device)
is the device being offline.

## Hello, consent and device report

The machine is not trusted. Every hello and event body is parsed strictly (`parseDeviceFrame`);
a hello that does not parse, names a generation this provider never bound, or names the installed generation under another runtime
identity is refused (`local.invalid_hello`, `local.identity_mismatch`) and nothing is stored. The
plugin keeps one row per device in its schema `plugin_device_local`: `connections` (the last
accepted hello and the owner's consent) and `bindings` (the current instance generation and what
the machine attested when it installed it).

- **Organization.** The first accepted hello records the organization authenticated by the kernel
  for the device credential. A conflicting stored organization causes `local.organization_mismatch`.
- **Consent.** The hello carries the owner's consent on the machine (`MachineConsent`: running
  outside the sandbox and host services, each `on`, `off` or `never`, and the approved host
  services with their files digests), stored as reported. A `consent` event replaces it when its
  revision is higher than the stored one; a lower revision, or the same one with other answers, is
  dropped. The consent is part of the report revision, so a change calls
  `ctx.devices.reportChanged`.
- **Machine.** Every hello, event and close names the kernel's machine id (the signed-in
  credential) and connection id. A hello from another machine than the recorded one (another
  `capybara-device login`, on this computer or another) gets a fresh record: the machine epoch
  moves on and it never attests the installed binding. A `replaced` close changes nothing by
  itself (it names the old machine both for a takeover by the same machine and for another
  machine's sign-in): the next hello tells them apart. A `revoked` close of the recorded machine
  moves the epoch. Events of any connection other than the recorded one are dropped.
- **Attestation.** An unbound hello (the program restarted, typically under a new runtime after an
  upgrade) marks the installed binding unattested: the instance is gone and the kernel recreates
  it, which binds a new generation.
- **`report()`** answers from the rows only: what the device may do on the computer (reads the
  computer except secrets and other connections, writes in the project if there is one, the
  workspace and temp, internet and localhost open, private addresses need approval), then running
  outside the sandbox and host services as the consent has them, in English and Chinese; the
  owner's home; the consent as read-only limits (with the number of approved host services);
  `reset: false`. Its revision includes the consent, pinned key epoch and revision, machine
  epoch, device directory, instance generation, runtime identity and stored support. A reconnect
  after an offline key change moves the revision even if the machine and consent stay the same.
  Times and connection ids are excluded. After a hello or event moved the revision the provider calls
  `ctx.devices.reportChanged`; after a create or resume the kernel reads the report again itself.
- **Refused project paths.** A machine's `project_refused` outcome becomes
  `ProjectPathRefusedError` with the fixed English and Chinese text of its refusal code
  (`other-connection`, `denied`; `PROJECT_REFUSAL_TEXT`): the machine is not trusted, so its
  message text never reaches the person. Any other code is an invalid answer.
- **Service replies.** A stop remains outstanding until the machine returns
  `{"ok":true,"result":null}`. A successful request carries one canonical base64 body.
  The provider rejects ambiguous replies and statuses for a different service.
- **Host service consent.** A machine's `consent_needed` answer to a host start (`{ key, digest,
  reason, prompt? }`) becomes `DeviceAccessError` `host_consent_missing`
  with `details` (`DeviceConsentRefusalDetails`: the machine's `reason` unchanged and the
  `prompt` id when there is one; the kernel words the model's text from them alone) whose English message says what the owner
  does on the computer: `capybara-device prompts allow <id>` for a prompt a computer without a
  display queued, `capybara-device services enable` after "Don't ask again" (`never`),
  `capybara-device services revoke` when the computer allows as many services as it can (`full`).
  A reason other than `never`, `not-now`, `timeout`, `declined`, `changed`, `revoked`, `full` and
  `rate_limited`, or a prompt that is no plain id, is an invalid answer.
- **`permissionSupport()`** answers from the rows only, never a machine round trip: the support the
  machine attested for the installed binding, with running outside the sandbox only while the
  owner's consent for it is not `never` (`off` keeps it: the machine asks its owner in a dialog on
  the first such call), and without any loopback claim of the machine's; closed when no binding is
  installed or no hello is stored.

A handle the machine will never serve again (the device's binding is a newer generation, or the
machine's last hello did not attest it) still reads its installed support, because the kernel
records support as evidence before a use and never treats a failed read as gone; its operations
answer `SandboxGoneError` before anything reaches the machine. That check runs in the calls that
start work (`operation`, `prepare`, `browse`, `background.start`); the calls about existing work
(`background` status, output reads, tails, stops, `revokeOperation`) go to the machine, which
refuses a generation it does not hold. A binding answer is installed only while the stored
connection record still names the machine and connection the request was sent through, so a late
answer of a replaced machine never re-attests the old generation. The kernel keeps such a dispatched
call's outcome unknown and rebuilds the instance, which binds a new generation; the next call runs
on it.

## Connecting a computer

The member guide `guides/connect.md` (place `device-connection`): `npm install -g @capybara-hq/device@next`,
`capybara-device login --url <deployment>`, then `capybara-device service install -c <device id>`
(it also starts the service; or `capybara-device start -c <device id>` in the foreground). Dial-in limits are the kernel's
`CAPYBARA_DEVICES__DIAL_IN__*` settings.

## Devices from before this plugin

Devices made before this plugin stay bound to the kernel's old `@local` provider and read as
unavailable. Their owners delete them and connect the computer again with `capybara-device login`,
choosing this provider.

## Tests

`test/e2e.test.ts` runs the published `capybara-device` (installed from npm into a temporary
directory: `CAPYBARA_TEST_DEVICE_LOCAL_E2E_VERSION`, or the test's default) against a kernel
with this plugin, only with `CAPYBARA_TEST_DEVICE_LOCAL_E2E=1` (Docker for the test containers):
sign-in through the code flow, a `Bash` call, a restart that keeps the binding and one under a
changed runtime that is rebound, another machine replacing the first, and device deletion. Each
program runs under a temporary `HOME` (its state in `~/.capybara/device` there). It needs a published `capybara-device`
that speaks protocol 8.
