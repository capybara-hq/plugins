---
"@capybara-hq/plugin-example-counter": patch
"@capybara-hq/plugin-example-board": patch
"@capybara-hq/plugin-browser": patch
"@capybara-hq/plugin-file-preview": patch
---

Bind HTTP routes with `ctx.http.registerRouter` (core plan task 3.2a), which replaces
`ctx.http.route`. example-board declares its live updates (`GET /ui/events`) as
`response: "stream"`, since the kernel now reads unary responses whole.
