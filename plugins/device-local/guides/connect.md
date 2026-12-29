# Connect a computer with capybara-device

Only connect to a platform you trust. Its server can control this computer within the limits
you allow. Open a terminal on the computer you want to connect. Use macOS or Linux with Node
22.12 or newer, or WSL on Windows. Upgrade older clients to a version that supports protocol 10
and reconfirm access.

## 1. Install the program

```bash title="Install capybara-device"
npm install -g @capybara-hq/device@next
```

## 2. Sign in

```bash title="Sign in to this platform"
capybara-device login --url {{publicUrl}}
```

The command opens a page in your browser (with `--no-browser` it prints the address and a code to
enter on any signed-in browser). There, pick the organization, then choose **Personal computer**. Create a
new device or move one of your connected devices to this computer. Signing in again from
another computer into the same device replaces the first one.

At login, choose separately whether to allow commands outside the sandbox and whether to
allow platform plugins to run host services. Both default to off. Only local action can turn
them on. The server can turn them off. Each action still needs authorization.

## 3. Keep it online

```bash title="Connect at login (recommended)"
capybara-device service install -c <device id>
```

This is the command `login` printed at its end, with your device id: it installs the service,
starts it right away and connects again at every login. Or run
`capybara-device start -c <device id>` to connect in the foreground until you stop it. The device
shows as online once the program is connected; while it is offline, agents cannot use it.

**If this computer is already connected elsewhere.** Each device this computer serves is one
connection, kept under its device id, with its own service. Choosing a new device in the browser, or
moving a device here from another computer, adds a connection; signing in again to a device this
computer already serves keeps its connection (run
`capybara-device service restart -c <device id>` if its service is installed). With more than one
connection every command needs `-c <device id>` (or the device name or host, when it is unique);
with only one, `-c` may be left out. `capybara-device status` lists the connections with their ids,
and `login` prints the exact next command, id included, at its end.

## What it may do

In the sandbox, the agent can read the computer except protected secrets and credentials,
the program's state and other connections' files. It can write to the project if present,
the device workspace and temporary storage. You can approve another directory for this
conversation only. Shell startup files, `~/.ssh`, Git hooks and configuration stay protected.

Public internet and localhost are open. Cloud metadata is blocked. The first request for a
private host asks you to allow it for this run. If you choose to remember it, the approval
lasts on this device until you revoke it or unlink the device.

Review the exact command and working directory in the conversation before approving a command
outside the sandbox. Automatic approvals apply only within the scope and time you confirm.
Approve the plugin, service and files before a host service first starts. Changed files need
fresh approval. Outside commands and host services run as your user.

Deleting the device, or `capybara-device logout`, revokes the computer's sign-in and stops the
program, which deletes only its credential file. The device's workspace
(`~/.capybara/workspace/<device id>`) and its internal directory (`~/.capybara/devices/<device id>`)
stay on your computer; delete them yourself when you no longer need them.

## If an upgrade is waiting for old work to stop

The program normally checks and stops old work automatically. If the upgrade is still
waiting, restart the original computer and reconnect with the original enrollment so the
platform can verify the reboot. Restarting the connection program alone is insufficient.

If verification is impossible, only the owner can confirm **Retire old work on this device**
on the device page. Capybara can't confirm the old computer stopped. Only continue if it is
wiped, turned off or no longer yours. Old commands are never re-run. Retirement records
that uncertainty. Enroll the device afresh afterward.

## Devices from before this provider

Devices created before this provider stay bound to the old built-in `@local` provider and are
unavailable. Delete such a device and connect the computer again with the steps above.
