---
"@capybara-hq/plugin-device-e2b": patch
---

A tagged kill of a foreground command no longer races its wrapper shell: the wrapper's process
group dies first, so the run is never reported as an ordinary exit 137, and the shell's own stderr
is discarded, so its "Killed" job report never lands in the command's output.
