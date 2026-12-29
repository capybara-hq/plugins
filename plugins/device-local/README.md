# @capybara-hq/plugin-device-local

Connect a computer through [capybara-device](https://www.npmjs.com/package/@capybara-hq/device).
This `device-provider@2` plugin uses `ctx.dialIn` over `capybara-device/10`. Upgrade older clients
and reconfirm access. Only protocol 10 is accepted.

## Provider declarations

| Declaration | Value | What it means |
| --- | --- | --- |
| `owner` | `true` | The owner consents on the computer when connecting it. |
| `outsideSandbox` | `true` | The owner can approve a reviewed command outside the sandbox within the local limit. |
| `privateHosts` | `true` | Ask on first access to an exact private host. Only proxy-aware clients can use it. |
| `egressAllowlist` | `false` | Public internet and localhost are open. Cloud metadata is blocked. |
| `hostServices` | `true` | The owner can approve a platform plugin service within the local limit. |

## Access on the computer

At login the owner chooses two independent limits for this connection. Running commands outside
the sandbox and running host services both default to off. Only local action can raise a limit.
The server can lower it. A local choice alone grants no command or service permission.

Sandboxed commands can read the computer except protected secrets, program state and other
connections' files. Writes stay in the project if present, the device workspace and temporary
storage. Additional directories last for one conversation. Protected paths stay blocked.
Private host approval lasts for one run unless the owner explicitly remembers that host.
Outside the sandbox, approve the exact reviewed command or use a scoped delegation.
Host service approval covers the named service and its files digest. Changed files require
fresh owner consent. Service calls require separate authorization.

## Lifecycle and relay

Each connection serves one device. The gateway owns its socket. The provider validates frames
and binds the machine to an instance generation. A replacement invalidates stale handles.
The hello and consent reports describe machine state. They cannot grant access.
Settings include `keepAwake`. Disabling the provider closes the connection with code 4004.

- `create` reserves the generation and returns the machine's roots. `resume` reports a retired
  generation as gone. `destroy` retires the instance. File system deletion forgets the binding
  and leaves the owner's files on the computer.
- Forward the kernel's rules on work calls. File reads and writes respect the negotiated frame
  size. Service traffic uses flat `service.*` operations. A cold start can transfer up to
  64 MiB across acknowledged frames on the original connection. A lost acknowledgement
  stops the upload before launch. A cache hit avoids transferring the files.
- Use a fresh UUIDv7 tag per command. Send exact tags in `kill({ tags })`, at most 1000 per batch
  and within the negotiated frame size. `killed` lists live commands actually stopped.
  `stopped` confirms durable cancellation, including unseen tags blocked from starting later.
  Retry missing acknowledgements against the same instance. A lost reply or `too_old` leaves
  the outcome uncertain. Never replay uncertain work.
- Forward the kernel's command authority source unchanged. An automatic grant (`auto`) stays
  active until withdrawn. A one-time approval (`once`) covers only its command. Command timeouts
  and service network leases still apply.
- Stop a delegated process tree by its exact service, placement and tree ID. A replacement
  connection cannot confirm a stop sent on the previous connection.

## Connecting a computer

The member guide `guides/connect.md` (place `device-connection`): `npm install -g @capybara-hq/device@next`,
`capybara-device login --url <deployment>`, then `capybara-device service install -c <device id>`
(this also starts the service). Alternatively run `capybara-device start -c <device id>` in the foreground. Dial-in limits are the kernel's
`CAPYBARA_DEVICES__DIAL_IN__*` settings.

## If an upgrade is waiting for old work to stop

The program normally checks and stops old work automatically. If the upgrade is still
waiting, restart the original computer and reconnect with the original enrollment so the
platform can verify the reboot. Restarting the connection program alone is insufficient.

If verification is impossible, only the owner can confirm **Retire old work on this device**
on the device page. Capybara can't confirm the old computer stopped. Only continue if it is
wiped, turned off or no longer yours. Old commands are never re-run. Retirement records
that uncertainty. Enroll the device afresh afterward.

## Devices from before this plugin

Devices made before this plugin stay bound to the kernel's old `@local` provider and read as
unavailable. Their owners delete them and connect the computer again with `capybara-device login`,
choosing **Personal computer** in the browser.

## Tests

`test/e2e.test.ts` runs the published `capybara-device` (installed from npm into a temporary
directory using `CAPYBARA_TEST_DEVICE_LOCAL_E2E_VERSION`) against a kernel
with this plugin, only with `CAPYBARA_TEST_DEVICE_LOCAL_E2E=1` (Docker for the test containers):
sign-in through the code flow, a `Bash` call, a restart that keeps the binding and one under a
changed runtime that is rebound, another machine replacing the first, and device deletion. Each
program runs under a temporary `HOME` (its state in `~/.capybara/device` there). It needs a published `capybara-device`
that speaks protocol 10 and supports service uploads (0.1.0-rc.79 or later).
