---
"@capybara-hq/plugin-browser": patch
---

Keep all Browser tool input schemas within the kernel's isolated tool-schema subset:
- `browser_permissions`: replace `uniqueItems: true` with a handler duplicate check and rewrite
  nullable `geolocation` as `type: ["object", "null"]`.
- `browser_storage`: replace `uniqueItems: true` on `kinds` with a handler duplicate check.
- `browser_fill_form`: replace `fields[].value` (`anyOf`) with mutually exclusive optional typed
  fields (`text`, `checked`, `values`), enforcing exactly one in the handler and mapping to the
  existing daemon `fill_form` request.
