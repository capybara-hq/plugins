---
"@capybara-hq/plugin-local-agents": patch
---

A start of the device's service that outlives the page action (on the isolated tier the
person handle ends with the action) keeps the page waiting: it shows the service running as
soon as it answers, without a reload, and after the machine's 90 s dialog shows "Not started:
approve on this computer and try again" instead of nothing.
