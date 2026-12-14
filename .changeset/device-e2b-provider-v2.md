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
A narrowing network stops existing work before and after updating E2B. File calls also carry rules.
E2B's metadata service remains reachable under every policy (design §6.5, plugins#521).

Review and approve the new database permission for the `instances`, `commands` and `stop_receipts` tables.
These retain UUIDv7 command history and cancellation requests across replicas and pauses. `kill` reports
durable acknowledgements in `stopped` and leaves paused work pending until resume. Exact stop
receipts survive command pruning until the VM binding is removed.

Upgrade retains device files. The provider cold-stops legacy instances and rebuilds them on the
same files through a kernel-authorized create. A pending legacy snapshot reports
`DeviceReplacementRequiredError` until that create can discard its memory. Allow two minutes
for the command clock window before retrying. Missing or hidden bindings never authorize deletion. Keep the API endpoint stable.

The provider now confirms background launches, writes managed output at the supplied path and
preserves the entire artifact beyond the tail cap. A fresh replica can finish cleanup after a
confirmed network change. Cross-replica network updates reject stale policies. An ambiguous
outstanding update leaves the device unavailable until reconciled. Directory-scoped writes are
refused. A verified survivor of a targeted stop may require a cold restart of the running VM.

`kill` rejects non-UUIDv7 tags before accessing history or retiring a VM. Old UUIDv7 stop receipts remain valid.
