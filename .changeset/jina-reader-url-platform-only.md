---
"@capybara-hq/plugin-jina": patch
---

`readerUrl` is platform-only, like `searchUrl`: when jina runs isolated, the kernel places a
platform API key only on a URL the platform chose, so with an org-overridable reader URL the
reader's key placement was refused and an isolated page read failed. An organization can still
save its own API key; it can no longer point the reader at another endpoint.
