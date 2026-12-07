---
"@capybara-hq/plugin-browser": patch
"@capybara-hq/plugin-collab": patch
"@capybara-hq/plugin-memory": patch
"@capybara-hq/plugin-todo": patch
---

Declare which tools can run without per-call confirmation and what each permission is for.
The browser asks before tab management, page script execution, site data access, and site
permission changes. Memory deletion also asks. Approve the new revisions to grant the
declared silent tool permissions.
