---
"@capybara-hq/plugin-push-jpush": patch
---

Keep the deployment config inside the isolated runtime's schema subset. Android application ids
are checked by a refinement rather than a `pattern`, and `oppo.notifyLevel` is an integer from 1 to
16 refined to 1, 2 or 16 rather than a union of literals. The accepted values are unchanged.
