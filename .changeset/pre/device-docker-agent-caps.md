---
"@capybara-hq/plugin-device-docker": patch
---

Exercise the Docker agent with only CHOWN, KILL, SETGID and SETUID after dropping all
default capabilities. Mirror the socket proxy rule for that exact set and check that
sandbox commands run without privileges.
