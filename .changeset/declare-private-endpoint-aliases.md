---
"@capybara-hq/plugin-object-store-s3": patch
"@capybara-hq/plugin-anthropic": patch
"@capybara-hq/plugin-openai": patch
"@capybara-hq/plugin-openai-compatible": patch
"@capybara-hq/plugin-ark": patch
"@capybara-hq/plugin-bailian": patch
"@capybara-hq/plugin-deepseek": patch
"@capybara-hq/plugin-device-e2b": patch
"@capybara-hq/plugin-telegram": patch
"@capybara-hq/plugin-jina": patch
---

Declare the `net.privateEndpoints` alias each plugin may be granted for its platform endpoint (`permissions.net.privateEndpoints`, core #1523): `object-store` for object-store-s3; `llm-gateway` for anthropic, openai, openai-compatible, ark, bailian and deepseek; `e2b` for device-e2b; `telegram-api` for telegram; `web-gateway` for jina. From the enforcing cutover, an operator's alias admits a plugin only when the plugin declares that alias name and its revision grant holds the key; the new key needs a new approval of a plugin that is not a bootstrap plugin. Requires plugin-sdk 0.1.0-rc.106 and a kernel that knows the field (0.1.0-rc.152 or later): an older kernel refuses the manifest.
