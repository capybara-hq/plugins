---
"@capybara-hq/plugin-slack": patch
---

Rename the `/env` slash command to `/device` to match the kernel's device command. Existing Slack apps need to update their App Manifest to replace `/env` with `/device`.
