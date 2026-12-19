---
"@capybara-hq/plugin-device-docker": patch
---

The socket proxy ACL takes core C4a's SecurityOpt rules (capybara-hq/core#2312): a container create
carries exactly `no-new-privileges` and one inline `seccomp={…}` profile, in either order; any
`seccomp`, `apparmor`, `label` or `systempaths` option that is not an inline profile, a lone entry,
an extra entry or a duplicate is refused.
