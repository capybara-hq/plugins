---
"@capybara-hq/plugin-local-agents": patch
---

A start of the device's service that the owner denies in the machine's dialog shows "Denied on
this computer: allow it there and try again" as soon as the kernel records the denial (the
device's `hostServiceStarts`), instead of "not started" after 90 s, or the host services setting
step when the denial came within the action's wait. A later read asks the owner nothing; a new
start by the person clears it. Needs `@capybara-hq/plugin-sdk` 0.1.0-rc.137.
