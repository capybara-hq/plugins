---
"@capybara-hq/plugin-browser": patch
---

The panel refreshes its loopback ports with the panel route's viewer scope rather than a
synthetic tool call, and the stream-ticket route waits for its single refresh within the route
budget. An isolated Browser's device access therefore ends with the route. Requires core
v0.1.0-rc.227 (plugin SDK rc.136).
