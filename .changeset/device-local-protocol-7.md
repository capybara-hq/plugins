---
"@capybara-hq/plugin-device-local": patch
---

BREAKING: device protocol 7 (`capybara-device/7`); protocol 6 machines are no longer read, so every
computer signs in again with a capybara-device that speaks protocol 7. Every operation carries the
kernel's operation rules (`scope.rules`) to the machine unchanged, instead of limits and a project
reach. The hello's machine consent is stored and a `consent` event updates it (both reported
through `ctx.devices.reportChanged`); the owner ceiling report, the project reach proof, the shared
project directories and loopback ports are gone. The report describes what a device with an owner
may do and the owner's consent, with no change hint; running outside the sandbox is supported
unless the owner chose never. A machine's `consent_needed` answer to a host start becomes
`host_consent_missing` naming what the owner runs on the computer (`prompts allow <id>`,
`services enable`, `services revoke`). Migration `0010_device_protocol_7_expand` locks both tables,
deletes the protocol 6 rows, adds a nullable `connections.consent` and lets `connections.mode` be
null; the protocol 6 columns stay, unread and unwritten, until the phase 2 release drops them and
requires the consent.
