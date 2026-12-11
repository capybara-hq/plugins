---
"@capybara-hq/plugin-device-docker": patch
---

Explain the Docker proxy endpoint to the super admin. The `endpoint` field gets help text (what the
socket proxy is, the formats, the Compose default) and a placeholder, and a new setup guide
`docker-host` (place `extension-deployment`, in the device section of the extension page) covers
what has to run, the bundled Compose, a proxy on the kernel's host, a separate Docker host on a
private network, the runtime, image pre-pull and the offline route, and local development. The
README gains the same "Run the Docker host" section.
