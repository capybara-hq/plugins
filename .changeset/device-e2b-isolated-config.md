---
"@capybara-hq/plugin-device-e2b": patch
---

The deployment config checks `domain` with a refinement instead of a JSON Schema `pattern`, so the
schema stays inside the isolated tier's deployment config subset. Accepted values are unchanged.
