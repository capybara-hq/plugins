---
"@capybara-hq/plugin-lark": patch
---

Prepare the directory for isolation. Two reviewed `credential-exchange` placements let the kernel
exchange app credentials for a `tenant_access_token` and attach it to GET requests under the
platform-only `apiUrl`:

- `directory`: the directory app, for tenant, department and member reads;
- `login-app`: the sign-in app, only for its tenant query (the same-app check).

With only the secrets' presence flags, the directory claims one reference per request and never
reads an app secret or a tenant token. `apiUrl` now defaults to `https://open.larksuite.com`, so the
placements always have a URL to check. The in-process path is unchanged.
