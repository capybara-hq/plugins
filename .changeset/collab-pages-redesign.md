---
"@capybara-hq/plugin-collab": patch
---

Redesign the project pages. The projects list is a grid of project cards (key mark, role, "awaiting
me" count, progress, people and agents, open items by type) with archived projects in a closed
section; the project page puts the item types in a scope with their counts, searches items and
draws board cards with the type, priority, people and agents, the agent's run and "awaiting you";
the item page shows a status mark, tab counts, a status select and links to the parent item and
the work conversation, with the overview in a card. The page queries return the data these screens
need (progress, member stacks, run and confirmation state, type and tab counts, child progress).
