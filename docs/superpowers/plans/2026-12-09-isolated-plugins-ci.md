# P2.1 isolated plugins CI and P2.2 Google isolated sign-in: implementation note

Tracking: capybara-hq/core#1519, plan rows P2.1 and P2.2 (core
`docs/superpowers/plans/2026-12-04-extension-permission-model.md`), and its rule that until the
catalog marks plugins isolatable, the harness and the plugins CI force isolation through test config,
never through the catalog.

Status: approved by the coordinator; core prerequisites merged (#1796, #1797, #1804, #1805); this
repository's part is `.github/workflows/isolated-plugins.yml`.

## 1. Starting point

The plugins repository could not run a plugin isolated:

- B1: `startTestKernel`, the replica runner and the dual-replica harness always set
  `KERNEL_FIXTURE_TRUST`, so every plugin ran in process. A plugin's tests may import only the
  allowlisted packages (`plugin-test-imports`), so they could not build a kernel without it.
- B2: the isolation stack (guard, HAProxy, probe) existed only in core's `isolation-load` harness,
  tied to a core checkout and not exported; the HAProxy policy and the compose overlay lived only in
  core.
- B3: no exported helper asserted the execution tier.
- B4: a config-declared archive had to pass the isolated section check, which admitted only
  `trigger-source@1`: identity sources (google), push providers and clients (theme-cyberpunk) were
  refused.
- B5: the fence, revocation and dropped-hint hooks of `isolation-load` were not exported.
- B6: the runtime image tag matching a kernel release was not pinned anywhere.

Already usable: the dedicated PostgreSQL identities (`prepareRlsTestDb` and friends), the published
runtime image `ghcr.io/capybara-hq/capybara-extension-runtime:<core version>` (the guard ships in
it), and the sandbox's `NetworkMode: "none"` (direct egress from an isolated lane is refused without
any setup).

## 2. Core prerequisites (merged)

- #1796: `KERNEL_ISOLATION_TEST_SEAMS`, a symbol-keyed kernel option (never config, environment or
  argv) with per-plugin test admission (`pushProviderFixture`, `identitySourceFixture`,
  `browserFullAccess`) that only ever tightens the execution decision, and a `net` seam mapping
  reviewed hostnames to local fakes with a test CA (decided over a test-only endpoint rewrite).
- #1797: `@capybara-hq/testing/isolation`, checkout-free: `startIsolationStack` (the guard from the
  runtime image on an internal-only network, HAProxy with a byte-identical copy of the policy,
  published on 127.0.0.1), `startIsolatedTestKernel` (no fixture trust, no auto-approval, operator
  grants recorded only for isolated reviews, `expectIsolated` for every archive),
  `expectIsolated` / `executionTierOf`, `ISOLATION_RUNTIME_IMAGE` synced at release.
- #1804: `startIsolatedDualReplica` with `fenceGrant`, `dropHints`, `revokeGrant` and
  `expectStopsServing`; `hostname:port` entries in the `net` seam for fakes on random ports.
- #1805: test kernels bind 127.0.0.1 (`http.host`).

## 3. This repository

- Workflow `isolated-plugins.yml`: ubuntu-24.04, a second dockerd with user namespace remapping (as
  core's `isolation-load`), the guard state directory, then `vitest run --project isolated` with
  `CAPYBARA_TEST_REQUIRE_ISOLATION=1`. The runtime image is pulled from GHCR by the stack.
- Tests: `plugins/<name>/test/isolated/*.isolated.test.ts`, skipped without the Engine socket and
  state directory variables.
- Coverage, first batch: todo, theme-cyberpunk, push-apns, push-fcm, push-jpush (tools/ci/README.md
  lists what each test asserts). google comes with P2.2.
- Triggers (decided): PRs by diff (the workflow's path filter), `main` and nightly in full, advisory
  (outside `ci-ok`) for at least two weeks of stable runs; documented in `tools/ci/README.md` and
  AGENTS.md.

## 4. P2.2: Google isolated sign-in, end to end

In the same environment, with the testing package's fake OAuth/OIDC server behind the `net` seam
(Google's reviewed hostnames mapped to it, its CA as the test CA, `identitySourceFixture` admission):

1. `authorizeUrl` carries only the reviewed parameters (no `hd`);
2. the browser callback: the kernel exchanges the code with the client secret, verifies the ID token
   and the JWKS;
3. the child gets an exchange handle, and `ctx.net.exchangeIdentity` returns the evidence;
4. the kernel signs in with the redeemed identity.

Assertions: the tier is isolated and the child never sees the secret, the code or a token;
`emailVerifiedRequireAny` holds (true with `hd`, true for gmail.com, false for another consumer
domain); the allowed-domain and consumer refusals answer `sso.account_not_allowed`; a replayed state
is refused. The run link and the assertions go on #1519 as the precondition of 2.5a.
