---
"@capybara-hq/plugin-jina": patch
---

Prepare web search for isolation. `searchUrl` is now platform-only, so an organization can no
longer override it (it can still override the API key and the reader URL). A reviewed credential
placement (`permissions.credentialPlacements`) lets the kernel attach the API key as a Bearer token
to GET requests under the search URL. An isolated revision claims that reference and never reads
the key. The in-process path is unchanged.
