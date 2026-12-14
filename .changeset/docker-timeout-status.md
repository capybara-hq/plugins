---
"@capybara-hq/plugin-device-docker": patch
---

Report confirmed background timeouts separately from ordinary exits and cancellations,
including after suspension. Rebuild the egress proxy image to read the new exit evidence.
