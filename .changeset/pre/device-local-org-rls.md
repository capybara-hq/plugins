---
"@capybara-hq/plugin-device-local": patch
---

Backfill and require Device Local binding ownership. Enable and force RLS on connections and
bindings after verifying the policy inventory. Deploy the authenticated first-hello release
and the owned-binding writer, drain older gateways and workers, and resolve orphan bindings
before upgrading to this release.
