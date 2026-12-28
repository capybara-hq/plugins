---
"@capybara-hq/plugin-local-agents": patch
---

Keep command names and argument hints reported by Claude Code and ACP tools inside the current local session. Discard them when the process stops or the session changes. This prepares command suggestions without enabling command execution or requesting extra permissions.
