---
"@capybara-hq/plugin-device-e2b": patch
---

Migration 0004 permanently drops legacy E2B tables and stranded work. Before upgrading,
fence and drain old providers, run `capybara devices e2b cleanup-legacy`, review the dry
run, then run `capybara devices e2b cleanup-legacy --confirm <digest>` with the printed
digest. Review `unattributed` VMs in the E2B dashboard. Plan E2B downtime to disable
`device-e2b`, upgrade it while disabled, then enable it again. A staged upgrade fails with
`Staged migration plugin_device_e2b/0004_drop_legacy_tables.sql must be expand-only`.
