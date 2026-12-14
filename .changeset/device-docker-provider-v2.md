---
"@capybara-hq/plugin-device-docker": minor
---

Provide `device-provider@2` (BREAKING: needs the SDK and kernel that ship it; `@1` no longer loads). The
provider declares `privateHosts` and `egressAllowlist`, no owner. Every call carries its rules: before each
command, `create`, `resume` and `ensureService` the plugin applies them to the instance's egress proxy,
which replaces the public network (ordered by device generation, then proxy ticket), closes the connections a narrower network no
longer covers at once, starts closed, and admits a private host only for the command that lists it (never
metadata, link-local, loopback or the deployment's `deniedCidrs`), reporting refused hosts as `asks` and
reached ones as `privateAccess`. `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and
`kill({ tags })` replace the operation surface; the staged operation runtime, the permission-support
report, `update`, `limitsApplyAt`, `networkAllowlist`, `killAll` and `killTagged` are gone, and the image no
longer ships `/opt/capybara-runtime`. Instances made before this version answer `gone` on resume and are
recreated on the same files.
The device keeps a `<name>-bg` volume (background spools, exit records and start markers, which live as long
as the device) and the image gains `/var/lib/capybara/bg`. A host revoked for the instance still reaches work
already running under its tag until that tag ends: private hosts are per command and the kernel owes the kill.

The `<name>-egress-conf` volume now stays with the file system. It records UUIDv7 command tags and stop
barriers. `kill` acknowledges durable cancellations in `stopped`, including unseen tags and repeated requests.
Rebuild both the sandbox and proxy images together.

A command supervisor reaps detached descendants before confirming cancellation. A failed targeted stop
leaves unrelated work running. Managed background output survives pruning until its deadline. The proxy
orders network changes across replicas and retires private access at command completion.

Docker requires the lifecycle fence at creation and `SandboxHandle.networkFence` on every later
rules-bearing call. The proxy rejects stale generations at publication and keeps its highest
generation across restarts and instance replacement.

`kill` rejects non-UUIDv7 tags before recording any stop in the batch.
