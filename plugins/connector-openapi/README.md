# @capybara-hq/plugin-connector-openapi

OpenAPI connector (connector@1): one tool per operation of an OpenAPI 3.0 / 3.1 HTTP API.

The endpoint takes the document (`specUrl`, fetched without credentials, or `specText`) and
`baseUrl`, the API's base URL. `baseUrl` is the credential origin: the kernel attaches the
connection's API key or token only to requests for its origin, so a connection with credentials
must set it (without it the kernel refuses the request with an error naming the field).

## Icon

`icon.svg`: the OpenAPI Initiative logo (owner: the OpenAPI Initiative (The Linux Foundation)), downloaded on
2026-11-08 from the OpenAPI Initiative style guide, https://github.com/OAI/OpenAPI-Style-Guide at
667578102402 (graphics/vector/OpenAPI_Logo_Pantone.svg and OpenAPI_Logo_White.svg). It is a
trademark of its owner, used only to identify the service this plugin connects to; the plugin is not
affiliated with or endorsed by the owner. The artwork is unchanged except for removing editor
metadata and setting a square viewBox; the lettering is omitted, as the style guide allows where a
purely graphical representation is required. It stays in color on both themes; on dark backgrounds
only the dark olive and grey parts switch to a light tint so the mark stays legible.
