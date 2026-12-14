---
"@capybara-hq/plugin-browser": minor
---

Open an isolated temporary browser profile for each conversation with private site access. Keep its login and viewer available during the lease and close them when access ends or changes.

After 30 minutes without a request or viewer, the private profile closes and its login is lost. Sign in again when you return. A viewer only shows tabs in its own browser profile, so a child conversation using the shared browser remains visible there.
