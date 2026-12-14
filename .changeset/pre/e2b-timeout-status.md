---
"@capybara-hq/plugin-device-e2b": patch
---

Report confirmed background timeouts with the supervisor's exit record. Keep ordinary
exit codes 124 and 137 distinct, even after a provider reconnect.

Preserve foreground output on a tagged kill and report a null exit code. A command that
exits with status 137 on its own keeps that numeric status.
