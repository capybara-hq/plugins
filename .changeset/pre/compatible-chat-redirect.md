---
"@capybara-hq/plugin-openai-compatible": patch
---

Explicitly refuse redirects on chat requests so isolated private endpoints can pass the host's redirect check without following a redirect.
