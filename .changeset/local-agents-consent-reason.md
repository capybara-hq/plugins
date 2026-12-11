---
"@capybara-hq/plugin-local-agents": patch
---

Requires plugin-sdk `^0.1.0-rc.115` (the device model phase 1). A consent refusal keeps the
machine's reason (`DeviceAccessError.details.reason`): `never` shows `capybara-device services
enable`, and a question queued on a machine without a display shows the dialog step with
`capybara-device prompts allow <id>`.
