---
"@capybara-hq/plugin-device-local": patch
---

Forward host device services: `ensureService` sends `host: true` (no `env`, no project reach) to a
machine that announced `hostServices` (any other gets a `DeviceAccessError` `capability_missing`),
a `consent_needed` answer becomes a `DeviceAccessError` `host_consent_missing`, and host service
events reach the kernel through `ctx.devices.serviceEvent`, acknowledged to the machine only once
stored. A stored connection keeps every feature the protocol defines (`hostServices` was dropped
when the row was read back, so every host start was refused as `capability_missing`), and the
package depends on the SDK prerelease that has these calls (`^0.1.0-rc.101`). The e2e test
runs capybara-device 0.1.0-rc.57 by default.
