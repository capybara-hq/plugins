---
"@capybara-hq/plugin-browser": minor
---

Open an isolated temporary browser profile for each conversation with private site access. Keep its login and viewer available during the lease and close them when access ends or changes.

After 30 minutes without a trusted request or verified viewer input, the private profile closes and its login is lost. Leaving the viewer open or a handoff unanswered does not extend access. Returning requires a fresh private scope and a new sign-in. A viewer only shows tabs in its own browser profile, so a child conversation using the shared browser remains visible there.
