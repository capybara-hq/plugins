---
"@capybara-hq/plugin-device-e2b": patch
---

Report confirmed background timeouts with the supervisor's exit record. Keep ordinary
exit codes 124 and 137 distinct, even after a provider reconnect.
