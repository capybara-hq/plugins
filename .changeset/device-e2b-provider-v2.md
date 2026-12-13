---
"@capybara-hq/plugin-device-e2b": minor
---

Provide `device-provider@2` (BREAKING: needs the SDK and kernel that ship it; `@1` no longer loads). The
provider declares `egressAllowlist` and no `privateHosts`: private addresses are E2B's own infrastructure,
refused by `denyOut` in every policy, never asked or reported, and a failed command that names one gets the
documented text in its stderr. Every call carries its rules: a file system is made closed, and `create`,
`resume`, `ensureService` and every command put the public network of the latest rules in force on the VM
(`PUT /sandboxes/{id}/network`, only when it differs), so a narrower allowlist applies at once to running
work. `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill({ tags })` replace the
operation surface; the staged operation runtime and its agent, the permission-support report, `update`,
`appliedNetwork`, `limitsApplyAt`, `networkAllowlist`, `killAll` and `killTagged` are gone.
A narrowing network updates E2B first and then kills the background commands and the service processes before
the call goes on (E2B documents nothing about open connections); the network is closed before a pause, and file
calls carry rules like commands. Tag records live on the VM's disk under `/var/lib/capybara/bg`.
