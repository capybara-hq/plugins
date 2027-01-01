# @capybara-hq/plugin-collab

## 0.1.0-rc.23

### Patch Changes

- 6f0c904: Keep work item keys together on narrow boards and wrap metadata and long names within each card.

## 0.1.0-rc.22

### Patch Changes

- 5577542: Label the work conversation link on item details “Open chat” in English and “打开会话” in Chinese.

## 0.1.0-rc.21

### Patch Changes

- edbea44: Keep typing and clearing the project item search responsive while the URL updates.

## 0.1.0-rc.20

### Patch Changes

- 1c47ce6: Keep the project item list's page, filters and sort order in the URL so Back and reload return to the same results. Reset stale pages when filters or matching items change.
  
  Use legible secondary text for missing values in project lists, details and settings.

## 0.1.0-rc.19

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.18

### Patch Changes

- 86d0769: Handle member profiles without reviewed name, avatar or active fields: show the member ID and the
  default avatar, and treat a member without an active status as active.
- 5a32e39: Declare the reviewed member fields `name`, `avatar` and `active` (`permissions.people.fields`), so
  collab shows member names and avatars, searches members by name and adds only active members.
- 86d0769: Declare `client.realm: "inPage"` for the browser client. The client still loads in the page under
  browser full-access review, and core will require the declaration once these versions are pinned.

## 0.1.0-rc.17

### Patch Changes

- 8120f9d: Validate `project_create`'s `key` argument against `^[A-Z][A-Z0-9]{1,9}$` directly in the tool handler and return an actionable `ToolError` when invalid, so isolated execution (where the kernel strips schema `pattern`) still enforces the project key format before writing.
- 989ff3c: Declare which tools can run without per-call confirmation and what each permission is for.
  The browser asks before tab management, page script execution, site data access, and site
  permission changes. Collab asks before creating or moving an item when a workflow default
  assigns it to another member. Memory deletion also asks. Approve the new revisions to grant
  the declared silent tool permissions.

## 0.1.0-rc.16

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.15

### Patch Changes

- 99bf4e7: Declare the model metadata caches, delayed jobs, and transactional outbox effects used by these
  extensions, with English and Chinese purposes for permission review.

## 0.1.0-rc.14

### Patch Changes

- d317d01: Declare inline bilingual permission purposes for the trigger source, collaboration tools, emitted events, inbox, read scopes, lifecycle hook, client UI components, and database tables.

## 0.1.0-rc.13

### Patch Changes

- d423594: Enable and force organization row security on Collab tables after the legacy outbox contract.
  Verify the policy inventory before enabling. Drain Collab writers during the upgrade and run
  the two-org handoff and delivery canaries before reopening traffic.
  
  Before activation, require zero waiting, delayed or failed jobs with missing or mismatched
  `opts.capybaraScope` in `cap.collab.collab-decisions`. Re-queue affected live work with its
  verified org and original schedule, then repeat the read-only queue inventory.

## 0.1.0-rc.12

### Patch Changes

- a0e11e1: Use the core prerelease with host services and conversation targets (SDK `^0.1.0-rc.101`).

## 0.1.0-rc.11

### Patch Changes

- 4e2550d: Remove the drained Collab event outbox and retired delivery columns. Preserve decision history
  and stored inbox item IDs.

## 0.1.0-rc.10

### Patch Changes

- fa789ce: Stage Collab events, inbox notices, decision resolutions, and timers with their mutations using durable extension effects. Preserve pending timer payloads and refuse cutover while the legacy event outbox still has outstanding work.

## 0.1.0-rc.9

### Patch Changes

- c0a2e4e: Add dark PostgreSQL tenant policies to the existing tables with an organization ID.

## 0.1.0-rc.8

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.7

### Minor Changes

- 59430f0: Add optional due dates (`YYYY-MM-DD`) on collab items across the data model, agent tools, item form, item detail facts, table sorting, board cards, and overdue counts on the projects list.

### Patch Changes

- ff26a81: Add an All (`全部`) scope to the project board that groups items across all types into four status-category columns (`Open`, `In progress`, `Review`, `Closed`), displays each card's own status badge, and resolves drag-and-drop moves against each item type's workflow and gates.

## 0.1.0-rc.6

### Patch Changes

- aea7fc0: The projects page shows its project cards again: it passed the empty state to the card grid even when
  there were projects, and the grid draws the empty state instead of its cards whenever it is given.

## 0.1.0-rc.5

### Patch Changes

- 292171f: Redesign the project pages. The projects list is a grid of project cards (key mark, role, "awaiting
  me" count, progress, people and agents, open items by type) with archived projects in a closed
  section; the project page puts the item types in a scope with their counts, searches items and
  draws board cards with the type, priority, people and agents, the agent's run and "awaiting you";
  the item page shows a status mark, tab counts, a status select and links to the parent item and
  the work conversation, with the overview in a card. The page queries return the data these screens
  need (progress, member stacks, run and confirmation state, type and tab counts, child progress).

## 0.1.0-rc.4

### Patch Changes

- bebeeb4: The project board takes the page's full width again (it was squeezed into one card-grid cell), and
  agents with a preset avatar draw the preset on board cards, the item page, the item list and the
  pickers instead of their name's initial.

## 0.1.0-rc.3

### Patch Changes

- 0a2feb8: Follow and unfollow collab items from the item page or with an agent tool. Watchers receive bilingual inbox notices for status changes, comments, and decision answers. Item events expose a filterable watcher list.

## 0.1.0-rc.2

### Patch Changes

- d2c6358: Collab acceptance fixes: the agent templates and the collab-workflow skill state that work an agent
  assigns to itself arrives as no event; gate answers are named 批准 / 驳回 in Chinese; closing an
  item cancels its open questions (inbox resolved, activity recorded, the asking pair told).
- c5d99b6: Inbox items in both UI languages: assignment and handoff notices, decision and gate items,
  reminders and escalations carry Chinese and English titles and bodies (the asker's question and
  option texts as written). Needs plugin-sdk 0.1.0-rc.89 (a kernel that takes localized inbox
  texts).

## 0.1.0-rc.1

### Patch Changes

- ca86a11: New plugin: **collab** (项目协作 / Projects), a project tracker for people and agents.
  
  - Projects with requirements, tasks and bugs, each moving through its type's workflow; statuses can
    need a person's confirmation (a request waits in the confirmer's inbox) and hand the item to the
    next member and their default agent.
  - Every item has a responsible person and, optionally, the agent working on it for them;
    assignment is a directed event that reaches the agent through the person's acceptance rule and
    opens the item's own conversation.
  - Agent tools for projects, items, comments, links, artifacts (links) and decisions; tools act as
    the conversation's owner and never answer decisions.
  - Decisions with options, recommendations, deadlines, reminders and escalation; answers from the
    inbox or the item page.
  - Pages: project list, board, table, item page and project settings; an item panel and properties
    section in the item's conversation and an item list on the agent page.
  - Events for automations (`trigger-source@1`) through a transactional outbox; agent run state from
    `run.lifecycle`; archived projects are read-only.
  - Agent templates (product, engineer, qa) and skills (collab-workflow, prd-writing, test-planning).
