---
"@capybara-hq/plugin-device-docker": patch
---

Report confirmed background timeouts separately from ordinary exits and cancellations,
including after suspension. Rebuild the egress proxy image to read the new exit evidence.

Preserve foreground output on a tagged kill and report a null exit code. A command that
exits with status 137 on its own keeps that numeric status.
