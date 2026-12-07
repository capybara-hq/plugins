---
"@capybara-hq/plugin-anthropic": patch
"@capybara-hq/plugin-bailian": patch
"@capybara-hq/plugin-collab": patch
"@capybara-hq/plugin-device-local": patch
"@capybara-hq/plugin-lark": patch
"@capybara-hq/plugin-local-agents": patch
"@capybara-hq/plugin-push-apns": patch
"@capybara-hq/plugin-push-fcm": patch
"@capybara-hq/plugin-slack": patch
"@capybara-hq/plugin-telegram": patch
"@capybara-hq/plugin-todo": patch
---

Defer database and key-value handle access until a registered handler or provider is invoked, so
extension setup can run without an active invocation.
