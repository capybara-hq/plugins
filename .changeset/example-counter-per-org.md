---
"@capybara-hq/plugin-example-counter": minor
---

The counter is per organization. `POST /inc`, `GET /count` and `POST /inc-later` are `member`
routes now (a member of the org with a personal API token, at
`/plugins/example-counter/orgs/:orgId/...`) instead of `public` ones, and each org has its own
count. Migration `0002_org_scope` adds `org_id` to `counters` and `events` under row-level security
and drops the old deployment-wide count, which belonged to no org. The delayed job carries its org,
and the `counter@1` report returns the requested org's count. The step comes from each call's
effective config (`caller.config`) and travels in the delayed job's data, not from the setup context,
which does not hold the deployment config on the isolated tier. On the isolated tier `ctx.db` exists
only in an org's lane, so the public routes, which ran without an org, failed there.
It also declares `permissions.outbox`: on the isolated tier `ctx.queue.add` becomes a durable
outbox effect, which the grant serves only when the manifest declares it.
