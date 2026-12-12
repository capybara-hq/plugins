---
"@capybara-hq/plugin-jina": patch
---

The `apiKey` character rule (printable ASCII without spaces, same message) is a refinement instead
of a regex: a regex becomes a JSON Schema `pattern`, outside the isolated tier's config subset,
which forced the plugin into full access (`execution.config.unsupported`). Its web search runs
isolated in the isolated plugins workflow, with the platform key placed by the kernel.
