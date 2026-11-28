---
"@capybara-hq/plugin-collab": patch
---

The projects page shows its project cards again: it passed the empty state to the card grid even when
there were projects, and the grid draws the empty state instead of its cards whenever it is given.
