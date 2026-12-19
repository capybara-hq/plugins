---
"@capybara-hq/plugin-device-e2b": patch
---

Calls that need the same network change no longer fail when they run in parallel: a call that finds
another call's network update in flight waits for it to settle (at most 5 s) and then runs. Rules
superseded by a newer call still fail at once. A VM where a login account's process ran before the
boot's hardening is cold-restarted once and hardened again; if that does not clear it, the error
says to suspend and resume the device. Where Yama exists, the hardening raises `ptrace_scope` to at
least 1, and it refuses the VM when it cannot.
