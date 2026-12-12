---
"@capybara-hq/plugin-connector-mcp": minor
"@capybara-hq/plugin-connector-openapi": minor
---

Connector credentials only as kernel references (core#1519 P3.2): `auth()`'s one-use `secretRef`
goes to `ctx.net.fetch`, which attaches the credential; the fallback that merged raw headers and
query parameters from an older kernel's `auth()` is gone, so both now need
`@capybara-hq/plugin-sdk` 0.1.0-rc.118 or newer (a kernel with connector credential references).
The credential origin (connector-mcp `url`, connector-openapi `baseUrl`) is marked with the SDK's
`credentialOrigin()`. An OpenAPI connection with credentials must set `baseUrl`. Both run on the
real isolated tier in the isolated plugins workflow (tool calls with a bearer, an API key in a
header or the query and an OAuth token refreshed once on a 401; a tool list larger than one page).
