---
"@capybara-hq/plugin-jina": patch
---

The reader (`web-fetch@1`) keeps the Jina API key in the kernel when jina runs isolated, as search
already does: a second credential placement, `reader` (`web-fetch.fetch`, a Bearer token on POST
requests under the reader URL), and the reader claims one reference per request instead of
reading the key. `configured` accepts the key's presence. Requires `@capybara-hq/plugin-sdk` 0.1.0-rc.121 and kernel 0.1.0-rc.174 or later (the
`web-fetch.fetch` operation, core 3.3a prerequisites).
