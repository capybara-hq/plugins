---
"@capybara-hq/plugin-collab": patch
---

Stage Collab events, inbox notices, decision resolutions, and timers with their mutations using durable extension effects. Preserve pending timer payloads and refuse cutover while the legacy event outbox still has outstanding work.
