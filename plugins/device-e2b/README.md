# E2B devices

The isolated plugin registers the E2B device type and its deployment settings. The kernel
holds the API key, pins the endpoints, manages each sandbox and its network policy, and
uses the v2 supervisor for device work. The kernel also owns the device report, command
ledger, stops and erasure. Pausing preserves files. Deleting the sandbox destroys them.

## Deployment

Use the matching kernel. As a super admin, enable the plugin and approve its permissions.
On the platform tab, save the E2B team key, API origin, domain, timeout and domain allowlist
setting. Leave the template blank for the first build.

Under **Sandbox template**, choose **Build template**. Saving settings alone never starts a
build. Building uses the deployment's E2B account and may incur charges. The kernel builds
a private template from its pinned image and fills the alias after verification. If the
requester loses super admin access, another super admin can select **Use this template**.

When the recipe changes, choose **Rebuild template**. New devices use the new template.
Existing devices keep their original template. Keep old aliases intact.

If startup configuration supplies `apiKey`, `apiUrl`, `domain` or `template`, follow the
[manual build and verification guide](https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#e2b-template)
and enter the verified private alias yourself.

| Setting | Value |
| --- | --- |
| `apiKey` | Secret API key for the intended team |
| `apiUrl` | HTTPS control-plane origin, for example `https://api.e2b.app` |
| `domain` | Lowercase sandbox domain, for example `e2b.app` |
| `template` | Automatically filled or manually verified private alias, 1–128 lowercase letters, digits, underscores or hyphens, beginning with a letter or digit |
| `timeoutSeconds` | Integer from 60 to 86400. Allow room for the kernel to suspend idle devices first. |
| `domainAllowlist` | Whether the E2B deployment supports domain allowlists |

Private deployments need the operator's `e2b` alias and the corresponding grant. Device
work follows the org network policy. The [metadata service limitation](https://github.com/capybara-hq/plugins/issues/521)
still applies.

## Upgrade

Plan E2B downtime for migration 0004. It permanently drops the plugin's
`instances`, `commands` and `stop_receipts` tables, including stranded work that
the kernel cannot resume. Downgrading cannot restore this history.

1. Before upgrading, save needed files, fence all in-process revisions and drain
   their workers. Keep legacy VM creation stopped.
2. Run `capybara devices e2b cleanup-legacy` with the original team's credentials.
   Keep the install enabled with its approved grant for private endpoints. Review
   the dry run, then run `capybara devices e2b cleanup-legacy --confirm <digest>`
   with the printed digest to delete the reviewed VMs. Inspect all `unattributed`
   VMs in the E2B dashboard. The CLI leaves those untouched. See the
   [kernel upgrade guide](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md).
3. Disable `device-e2b`, upgrade it while disabled, then enable it again. E2B
   devices are unavailable during this interval. An enabled staged upgrade fails
   with `Staged migration plugin_device_e2b/0004_drop_legacy_tables.sql must be expand-only`.

## Icon

`icon.svg`: the E2B symbol (owner: E2B), downloaded on 2026-11-08 from the E2B brand page, https://e2b.dev/brand
(e2b-symbol-fire-orange-s.svg). It is a trademark of its owner, used only to identify the service
this plugin connects to; the plugin is not affiliated with or endorsed by the owner. The artwork is
unchanged except for removing editor metadata and setting a square viewBox.
