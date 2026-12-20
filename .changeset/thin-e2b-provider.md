---
"@capybara-hq/plugin-device-e2b": patch
---

Move E2B device work to the kernel transport. Drain old revisions before the migration drops
their tables. Configure the HTTPS origin, sandbox domain, reviewed template and other deployment
settings explicitly. Follow the matching kernel's upgrade guide for legacy sandbox cleanup.
