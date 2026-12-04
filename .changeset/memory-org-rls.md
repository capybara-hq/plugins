---
"@capybara-hq/plugin-memory": patch
---

Backfill Memory graph ownership and enable and force row security across the verified Memory
table inventory. Before upgrading, deploy the release that writes owned graph rows and drain
older embedding workers. Repair any unowned or cross-organization edges before activating.

Before activation, require zero waiting, delayed or failed jobs with missing or mismatched
`opts.capybaraScope` in `cap.memory.memory-embed`. Re-queue affected live work with its
verified org and original schedule, then repeat the read-only queue inventory.
