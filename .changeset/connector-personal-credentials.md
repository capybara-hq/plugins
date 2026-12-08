---
"@capybara-hq/plugin-connector-mcp": patch
"@capybara-hq/plugin-connector-openapi": patch
---

Declare `permissions.personalCredentials`, so templates with personal credentials keep working
once the kernel releases a linked personal credential only to a provider that declares it.
