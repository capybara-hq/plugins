---
"@capybara-hq/plugin-collab": patch
---

Validate `project_create`'s `key` argument against `^[A-Z][A-Z0-9]{1,9}$` directly in the tool handler and return an actionable `ToolError` when invalid, so isolated execution (where the kernel strips schema `pattern`) still enforces the project key format before writing.
