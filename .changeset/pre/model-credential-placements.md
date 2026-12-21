---
"@capybara-hq/plugin-anthropic": patch
"@capybara-hq/plugin-openai": patch
"@capybara-hq/plugin-openai-compatible": patch
"@capybara-hq/plugin-deepseek": patch
---

Use kernel-managed API keys for isolated Anthropic, DeepSeek, OpenAI and OpenAI-compatible requests. Keep keyless endpoints unauthenticated. When no Anthropic model IDs are configured, look up the defaults in the model list.
