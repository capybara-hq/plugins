---
"@capybara-hq/plugin-slack": patch
"@capybara-hq/plugin-lark": patch
---

Tie each deployment config field to the capability that reads it (channel, sign-in or directory) and mark the sign-in setup guide as the sign-in capability's, so the extension page can group them per capability. Requires plugin-sdk 0.1.0-rc.105.
