---
"@capybara-hq/plugin-local-agents": patch
---

Correlate Claude Code replies with submitted inputs when supported. Ignore late replies for other inputs. An untagged success no longer dismisses a pending approval after Claude acknowledges the current input. Builds without matching echoes keep activity unknown. A conflicting result withdraws the running indicator without releasing queued input.
