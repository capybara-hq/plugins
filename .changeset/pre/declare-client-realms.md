---
"@capybara-hq/plugin-collab": patch
"@capybara-hq/plugin-memory": patch
"@capybara-hq/plugin-theme-cyberpunk": patch
"@capybara-hq/plugin-local-agents": patch
---

Declare `client.realm: "inPage"` for the browser client. The client still loads in the page under
browser full-access review, and core will require the declaration once these versions are pinned.
