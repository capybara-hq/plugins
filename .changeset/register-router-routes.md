---
"@capybara-hq/plugin-example-counter": patch
"@capybara-hq/plugin-example-board": patch
"@capybara-hq/plugin-browser": patch
"@capybara-hq/plugin-file-preview": patch
---

Bind HTTP routes with `ctx.http.registerRouter` (core plan task 3.2a), which replaces
`ctx.http.route`; these four now need `@capybara-hq/plugin-sdk` 0.1.0-rc.117 (kernel
0.1.0-rc.169). example-board declares its live updates (`GET /ui/events`) as
`response: "stream"`, since the kernel now reads unary responses whole. example-board and browser
declare `surfaces` on every `embed` route (core plan task 3.2c): a board route accepts embed
tickets of `board` and `board-conv` only, a browser route those of the `browser` panel only.
