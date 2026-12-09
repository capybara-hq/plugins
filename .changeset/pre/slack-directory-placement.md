---
"@capybara-hq/plugin-slack": patch
---

Prepare the directory for isolation. A reviewed credential placement
(`permissions.credentialPlacements`) lets the kernel attach `directory.botToken` as a Bearer token to
POST requests under the platform-only `apiUrl`. With only the token's presence flag, the directory
claims one reference per request and never reads the token. The in-process path is unchanged.
