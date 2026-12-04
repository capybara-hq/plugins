---
"@capybara-hq/plugin-collab": patch
---

Enable and force organization row security on Collab tables after the legacy outbox contract.
Verify the policy inventory before enabling. Drain Collab writers during the upgrade and run
the two-org handoff and delivery canaries before reopening traffic.

Before activation, require zero waiting, delayed or failed jobs with missing or mismatched
`opts.capybaraScope` in `cap.collab.collab-decisions`. Re-queue affected live work with its
verified org and original schedule, then repeat the read-only queue inventory.
