---
"@capybara-hq/plugin-device-docker": patch
---

The socket proxy ACL takes core C4a's SecurityOpt rules (capybara-hq/core#2312): a container create
carries exactly `no-new-privileges` and one inline `seccomp={…}` profile, in either order; any
`seccomp`, `apparmor`, `label` or `systempaths` option that is not an inline profile, a lone entry,
an extra entry or a duplicate is refused.

It also takes core C4b's delete by Id: `DELETE /v1.44/containers/<64-hex>` reaches the guard
(`p_container_id`), which admits it only for a device's egress proxy, so a stale holder never
removes a newer proxy under the same name. A short, uppercase or longer Id, another method and
another API version are refused.
