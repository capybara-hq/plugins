---
"@capybara-hq/plugin-todo": patch
---

Backfill current todo list ownership and enable and force row security on current lists and
snapshots. Roll out the owned-list writer before applying the migration. Resolve any lists
without verified ownership and drain older writers before activating.
