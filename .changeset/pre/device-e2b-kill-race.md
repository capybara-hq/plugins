---
"@capybara-hq/plugin-device-e2b": patch
---

A tagged kill of a foreground command no longer races its wrapper shell: the wrapper's process
group dies first, so the run is never reported as an ordinary exit 137. The command runs in a
subshell that redirects its stderr only in the child that becomes `timeout`, so the shell's
"Killed" job report (dash writes it while a command's redirections are still in effect) never
lands in the command's output.
