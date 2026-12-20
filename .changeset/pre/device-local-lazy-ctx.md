---
"@capybara-hq/plugin-device-local": patch
---

Register the device provider during isolated setup without reading `ctx.dialIn` or
`ctx.devices`. In-process operations access these capabilities when they run.
