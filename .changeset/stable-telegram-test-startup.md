---
"@capybara-hq/plugin-telegram": patch
---

Speed up Telegram's replica tests by loading TypeScript only for their fixtures and wait for update delivery before checking the polling offset.
