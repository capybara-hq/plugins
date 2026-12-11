---
"@capybara-hq/plugin-local-agents": patch
---

The readiness steps follow the machine's own dialogs (plugin-sdk phase 1 device model): a missing
consent says to allow local agents in the dialog on the computer (`capybara-device prompts list`
on a computer without a display), and a machine whose owner refused host services shows
`capybara-device services enable`. The allow command and the outside-sandbox step are gone, and
the device's `hostServices` replaces `outsideSandbox`.
