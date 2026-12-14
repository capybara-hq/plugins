---
"@capybara-hq/plugin-anthropic": patch
"@capybara-hq/plugin-ark": patch
"@capybara-hq/plugin-bailian": patch
"@capybara-hq/plugin-deepseek": patch
---

Cancel catalog requests when the caller stops discovery, including Ark endpoint discovery and
Anthropic model lookups during streaming. Return throttled Bailian image polls to the kernel
with the retry delay instead of repeating them.
