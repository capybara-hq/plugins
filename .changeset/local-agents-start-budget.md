---
"@capybara-hq/plugin-local-agents": patch
---

Starting the host service waits for the owner's dialog on the machine: the plugin's start budget
is 110 s (a stop keeps 45 s), and a page action starts it, waits
about 3 s, then answers "Starting; confirm on this computer." while the start goes on in the
background and records its outcome. The page shows a notice and polls for up to two minutes
while a start is pending; a passive read does not start the service again meanwhile.
