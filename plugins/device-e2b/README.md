# E2B devices

The isolated plugin registers the E2B device type and its deployment settings. The kernel
holds the API key, pins the endpoints, manages each sandbox and its network policy, and
uses the v2 supervisor for device work. The kernel also owns the device report, command
ledger, stops and erasure. Pausing preserves files. Deleting the sandbox destroys them.

## Deployment

Use the matching kernel and a prebuilt E2B template containing its pinned supervisor.
The super admin supplies all six platform settings.

| Setting | Value |
| --- | --- |
| `apiKey` | Secret API key for the intended team |
| `apiUrl` | HTTPS control-plane origin, for example `https://api.e2b.app` |
| `domain` | Lowercase sandbox domain, for example `e2b.app` |
| `template` | Reviewed template alias, 1–128 lowercase letters, digits, underscores or hyphens, beginning with a letter or digit |
| `timeoutSeconds` | Integer from 60 to 86400. Allow room for the kernel to suspend idle devices first. |
| `domainAllowlist` | Whether the E2B deployment supports domain allowlists |

Private deployments need the operator's `e2b` alias and the corresponding grant. Device
work follows the org network policy. The [metadata service limitation](https://github.com/capybara-hq/plugins/issues/521)
still applies.

## Upgrade

Save needed files, fence all in-process revisions and drain their workers before
upgrading. Record that no old replica can restart. Since rc.46 only the kernel
manages E2B state. Migration 0004 permanently drops the plugin's `instances`,
`commands` and `stop_receipts` tables. Use a non-staged migration after the drain.
If the guard finds unfinished commands, pending stops, policy writes, cleanup or
retirements, reconcile that work against the legacy VMs before proceeding.
Downgrading cannot restore this history.

Review the dry run of `capybara devices e2b cleanup-legacy`. Use `--confirm <digest>` with
its printed digest to delete only attributed VMs. Unattributed VMs require manual review. See the
[kernel upgrade guide](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md).

## Icon

`icon.svg`: the E2B symbol (owner: E2B), downloaded on 2026-11-08 from the E2B brand page, https://e2b.dev/brand
(e2b-symbol-fire-orange-s.svg). It is a trademark of its owner, used only to identify the service
this plugin connects to; the plugin is not affiliated with or endorsed by the owner. The artwork is
unchanged except for removing editor metadata and setting a square viewBox.
