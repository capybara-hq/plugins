---
"@capybara-hq/plugin-device-docker": patch
---

Add sandbox service launches and leased Unix socket relays to the shared v2 supervisor.
Update the agent tree digest. Each transport still requires a compatible kernel and image
before it can enable service calls.
