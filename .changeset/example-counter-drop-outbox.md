---
"@capybara-hq/plugin-example-counter": patch
---

Drop `permissions.outbox`. It was a stopgap for the isolated tier, where `ctx.queue.add` needed the
`outbox` permission; since kernel 0.1.0-rc.174 the queue carries its own outbox, so `queue` alone
is enough.
