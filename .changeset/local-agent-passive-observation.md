---
"@capybara-hq/plugin-local-agents": patch
---

Expose passive, placement-scoped activity snapshots inside the local agent daemon. Codex can confirm running and idle, and ACP can confirm idle. Claude Code activity stays unknown because its stream lacks a per-input acknowledgement. No observation launches a process or requests a refresh.
