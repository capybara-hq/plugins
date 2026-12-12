---
"@capybara-hq/plugin-example-counter": patch
---

The deployment config's `step` is `.int().min(1)` instead of `.int().positive()` (same values
accepted): `positive()` becomes `exclusiveMinimum`, outside the isolated tier's config subset, which
forced the plugin into full access (`execution.config.unsupported`). It now runs isolated in the
isolated plugins workflow (its migrations, public routes, queued job and `counter@1` report).
