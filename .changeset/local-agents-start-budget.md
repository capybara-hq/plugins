---
"@capybara-hq/plugin-local-agents": patch
---

Starting the host service waits for the owner's dialog on the machine: conversation target calls
that may start it get a 110 s budget (a stop keeps 45 s), and a page action starts it, waits
about 3 s, then answers "Starting; confirm on this computer." while the start goes on in the
background and records its outcome. The page polls for up to two minutes while a start is pending.
