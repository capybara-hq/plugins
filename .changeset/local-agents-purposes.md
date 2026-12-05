---
"@capybara-hq/plugin-local-agents": patch
---

Declare a purpose (zh and en) for every permission of local-agents: the conversation target it provides, its client code and page component, the `agents` device service and its six tables. Missing purposes become errors at the enforcing cutover (core task 1.5a). The keys are unchanged, but the purposes are part of the review hash, and a revision without them cannot be granted (the grant store refuses it), so installed local-agents revisions have no grant today: approve this revision on each deployment that runs local-agents.
