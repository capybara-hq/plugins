# CI

`.github/workflows/ci.yml` is the merge gate (`ci-ok`); `tools/ci/src/affected.ts` computes what a PR
runs (AGENTS.md, "CI and checks", lists the rules). This file covers full-suite balancing and the advisory workflow.

## Full-suite test shards

Only a full two-shard run of `ci.yml` sets `CAPYBARA_CI_BALANCE=1`. Vitest passes its discovered
specifications to the sequencer in `vitest.config.ts`. It assigns the longest estimated file to
the least loaded shard, breaking ties by project, repository-relative path and shard index.
The timing table supplies weights only. Files absent from the table still run. Vitest retains
its normal sorting, project group order and serial isolated tests. Diff runs keep their directory
filters and one shard. The advisory workflow does not set the flag.

To refresh `tools/ci/src/shards.ts`, collect both test jobs from three successful full runs on
main. Strip ANSI escapes and take the median reported Vitest file duration in milliseconds per
relative path, retaining medians of at least 2,000 ms. Drop removed paths. Smaller, skipped and
new files get a 500 ms estimate. The initial sample used runs
[50974485856](https://github.com/capybara-hq/plugins/actions/runs/50974485856),
[50780036525](https://github.com/capybara-hq/plugins/actions/runs/50780036525) and
[50777345968](https://github.com/capybara-hq/plugins/actions/runs/50777345968).
Across those jobs the Node project took roughly half its summed file time in wall time.
The Docker project's single long agent contract ran for about 333 s on its own, so the allocator
charges its full cost and puts more Node work on the other shard. Recheck these ratios if the
runner size or Docker suite changes. Compare Vitest Duration across both jobs after refreshing.

## Isolated plugins (advisory)

`.github/workflows/isolated-plugins.yml` runs official plugins on the **real isolated extension
tier** with `@capybara-hq/testing/isolation` (plan P2.1, capybara-hq/core#1519): the kernel's sandbox
supervisor, the Engine guard behind its HAProxy policy, a dedicated user-namespaced Docker Engine and
the per-lane PostgreSQL gate, from published packages and the published runtime image only (the
image of the core release the lockfile pins, `ISOLATION_RUNTIME_IMAGE`). No plugin runs there with
fixture trust or auto-approval: the harness records only isolated grants, and a plugin that would
need full access fails to start.

- **Tests:** `plugins/<name>/test/isolated/*.isolated.test.ts`, the vitest project `isolated` (files
  one at a time). They need `CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET` (the dedicated Engine's socket)
  and `CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY` (the guard state directory) and skip without them,
  so `ci.yml` and a developer's `pnpm test` pass them by. The workflow sets
  `CAPYBARA_TEST_REQUIRE_ISOLATION=1`, which turns that skip into a failure.
- **Covered:** device-e2b (brokered registration and child config without `apiKey`),
  device-docker (packed provider registration without raw access), todo (isolated start,
  its tables in its own schema, a revocation on one of two
  replicas stopping both, the sibling with its hints dropped), theme-cyberpunk (its server isolated
  with its in-page client granted the browser realm; refused without that grant), push-apns,
  push-fcm and push-jpush (a push made through the public API, delivered by the kernel's push broker
  to a local TLS fake that the net seam maps the reviewed origins to, with the credential the broker
  signed or placed), and google (P2.2: Sign in with Google end to end, the kernel exchanging the
  code and verifying the ID token from the reviewed identity policy against the fake OIDC provider
  behind an HTTPS front for Google's hostnames; `emailVerifiedRequireAny`, the domain and consumer
  refusals, a foreign-key ID token and a replayed state); connector-mcp and connector-openapi
  (P3.2, under the `connectorFixture` admission: tool calls with a bearer, an API key header or
  query and an OAuth token the kernel attaches from the child's one-use reference, a 401 refreshed
  once and retried, a tool list larger than one codec page, MCP resources and prompts; the fakes
  behind an HTTPS front for their public hostnames, the scripted model imported by a super admin),
  example-counter (its migrations under its own login, its public routes under the
  `httpRoutesFixture` admission, its queued job and its `counter@1` report) and jina's web search
  (the platform key placed by the kernel on the reviewed search URL; `webFetchFixture` admits its
  not yet isolatable `web-fetch@1`).
  Catalog 20 admits `channel@1` directly for Slack, Telegram and Lark on two replicas (P4.2).
  Lark checks event deduplication across webhook and long-connection delivery during gateway
  takeover. Slack and Telegram send webhook replies through the kernel's channel broker to
  fake vendor APIs over HTTPS. They check that acknowledgments wait for the `onEvent` enqueue
  and are withheld past the deadline. Block actions and callbacks have no effect without a live
  card token. Telegram also checks long-poll lease takeover when the holder is killed.
  The packed model-provider suites (P4.4a) exercise Anthropic, Ark, Bailian, DeepSeek, OpenAI
  and OpenAI-compatible through `describeModelProviderConformance`. Catalog 18 admits
  `model-provider@2` directly. The test kit generates credentials and routes reviewed HTTPS
  hosts to each provider's fake upstream.
- **Triggers:**
  - PRs (not drafts) **by diff**, through the workflow's GitHub path filter: the covered plugins,
    `pnpm-lock.yaml` (the core packages, and with them the runtime image), root `package.json`,
    `vitest.config.ts`, `vitest.setup.ts` and the workflow itself. A second dockerd, the runtime
    image pull and one isolation stack per file take minutes; running it on every PR would hold the
    org's shared runners for nothing. Add a plugin to the path filter when it gets isolated tests.
  - Pushes to `main` and a nightly run (19:40 UTC): everything, to catch what a new core release
    changes.
  - `workflow_dispatch` on any branch.
- **Advisory:** not part of `ci-ok` and not a required status. After two weeks of stable runs on
  `main` and the nightly schedule it can join `ci-ok` (then by diff on PRs as above), in a reviewed
  PR that updates this section, AGENTS.md and `ci.yml`.
- **Locally:** on Linux, prepare a dedicated Engine and a state directory as the workflow does
  (`@capybara-hq/testing`'s `isolation/README.md` describes the host), set the two variables and run
  `pnpm exec vitest run --project isolated`.
