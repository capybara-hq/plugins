# Collab board across item types

[Issue #365](https://github.com/capybara-hq/plugins/issues/365) adds an "All" (`全部`) scope to the
collab project board so members can view and move requirements, tasks, bugs, and custom item types
together, matching the list view.

## Approach

Swimlanes per type are rejected: `@capybara-hq/plugin-client`'s `Board` component models columns
and cards without lanes, so swimlanes would require a core design-system change first. Instead,
the all-types board groups items into four shared columns by status category:

| Column | Categories (in drop-priority order) | Localized name |
| --- | --- | --- |
| `open` | `backlog`, `todo` | 待处理 / Open |
| `in_progress` | `in_progress` | 进行中 / In progress |
| `review` | `review` | 评审中 / Review |
| `closed` | `done`, `canceled` | 已结束 / Closed |

An omitted `type` parameter now means All for both the board and the list. `ProjectFrame` offers
the All option first in both views, carrying the sum of `typeCounts` on the board. Selecting a
specific item type keeps the existing per-workflow board unchanged, with one column per status and
locked indicators on gated columns.

`project.board` returns `type: string | null` (`null` on the category board), `categories` on each
category column, `workflows` (every type's `StatusInfo[]` in board order), and `statusName` +
`statusCategory` on every `BoardCard`. Ordering, filtering, `typeCounts`, and the 500-card limit
(`BOARD_MAX_CARDS`) stay the same. On the category board, each card renders its own type's status
name as a badge alongside its type badge.

## Drag and gates

Category columns are never shown locked because whether a move hits a gate depends on the dragged
card's type and resolved target status. A pure client helper (`src/client/board-drop.ts`) maps
cards to columns and resolves drops:

- Candidates are the statuses in the card's own workflow whose category belongs to the target
  column, allowed by the card's current status `next` list (empty `next` means any status),
  excluding the card's current status.
- Candidates are ordered by the column's category order (`done` before `canceled` in `closed`;
  `backlog` before `todo` in `open`) and then by workflow position; the first candidate wins.
- When no candidate exists, `canMove` returns `false`.

A valid drop calls the existing `item.move` action with the resolved status key. Server-side
`item.move` is unchanged and continues to enforce workflow transitions and gates: a confirmer's
drop moves the item, while anyone else's drop creates a gate confirmation request and returns a
toast that snaps the card back.

## AGENTS.md rules touched

- Keep `plugins/collab` dependent only on `@capybara-hq/plugin-sdk` and `@capybara-hq/plugin-client`
  (no core checkout or kernel imports) and preserve the multi-replica discipline (read-only module
  constants annotated with `capybara:allow-module-state`).
- Reuse forwarded design components (`ListPage`, `Board`, `Badge`) with bilingual `zh`/`en` copy
  (no `企业` or Latin `agent` in Chinese copy).
- Add unit tests for the drop resolver, extend client and page query tests without fixed sleeps or
  per-test timeouts, and add a changeset for `@capybara-hq/plugin-collab`.
