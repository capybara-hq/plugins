---
"@capybara-hq/plugin-device-e2b": patch
---

A template auto-build that fails at its `[base]` step (pulling the image) is rebuilt once without
E2B's build cache. E2B caches a failed pull under the step's hash and answered every later build of
the same image with it (seen with 0.1.0-rc.42). A second failure is the usual error pointing at the
`template` setting; other build failures are never forced.
