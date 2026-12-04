---
"@capybara-hq/plugin-collab": patch
---

Enable and force organization row security on Collab tables after the legacy outbox contract.
Verify the policy inventory before enabling. Drain Collab writers during the upgrade and run
the two-org handoff and delivery canaries before reopening traffic.
