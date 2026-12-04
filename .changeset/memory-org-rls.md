---
"@capybara-hq/plugin-memory": patch
---

Backfill Memory graph ownership and enable and force row security across the verified Memory
table inventory. Before upgrading, deploy the release that writes owned graph rows and drain
older embedding workers. Repair any unowned or cross-organization edges before activating.
