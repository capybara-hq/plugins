---
"@capybara-hq/plugin-connector-mcp": minor
"@capybara-hq/plugin-connector-openapi": minor
---

The connectors accept brokered credential references: when the kernel's `auth()` returns a
`secretRef`, every request passes it to `ctx.net.fetch`, which attaches the credential itself, so
the plugin never holds the token or key. An older kernel's headers and query parameters are still
merged for this release. The endpoint fields that may receive credentials are marked as the
credential origin: MCP `url`, OpenAPI `baseUrl` (never `specUrl`); a connection with credentials
to an OpenAPI service sets `baseUrl`. An asynchronous `onToolsChanged` that fails is logged.
