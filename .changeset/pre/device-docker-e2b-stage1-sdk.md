---
"@capybara-hq/plugin-device-docker": patch
"@capybara-hq/plugin-device-e2b": patch
---

Build against the stage 1 device SDK. An operation scope now carries either owner `rules` (for a
device with an owner) or `filesystem` and `network`. These devices have no owner, so they still run
only the filesystem and network form. A scope with `rules` is refused before any effect, with
`SandboxPermissionUnsupportedError`. Nothing else changes.
