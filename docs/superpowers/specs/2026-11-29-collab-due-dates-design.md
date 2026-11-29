# Collab item due dates

[Issue #364](https://github.com/capybara-hq/plugins/issues/364) adds optional calendar due dates to
collab items so teams can track deadlines on the item page, board cards, table, conversation panel,
and projects list.

## Approach

Store a nullable `due_date date` column on `plugin_collab.items` in an expand-only migration
(`0003_item_due_date.sql`), paired with a partial index on `(org_id, project_id, due_date)` for open
items (`due_date IS NOT NULL AND closed_at IS NULL`). A calendar date (`YYYY-MM-DD`, no time of day
or time zone) matches `<input type="date">` and avoids off-by-one-day shifts across viewers in
different time zones.

Validate input in the domain (`checkDueDate`) as a real calendar day `YYYY-MM-DD` (or `null` to
clear). Expose `dueDate` across `createItem` / `updateItem`, the `item_create` / `item_update` /
`item_get` tools, the `dueDate` trigger event fact, and the page query/action contract (`BoardCard`,
`ItemRow`, `ItemDetail`, `PanelItem`, `ItemCreatePayload`, `ItemUpdatePayload`, and `"due"` sorting
with nulls last).

## Overdue display and reminders

An open item (`closed_at IS NULL`) whose `dueDate` is strictly before today is overdue:

- **Item detail, table, board cards, and conversation panel** show the due date and flag overdue
  open items against the viewer's local calendar day. Closed items show the date without an overdue
  badge.
- **Projects list** counts each project's overdue open items (`due_date < CURRENT_DATE AND closed_at
  IS NULL`) in one aggregate query and shows an attention chip when the count is non-zero.
- **Reminders / escalations**: item due dates are intentionally kept separate from the decision
  reminder/escalation queue (`decisions-queue.ts`). Decisions are blocking questions and gates with
  exact timestamps and escalating addressees; item due dates are planning milestones for human and
  agent visibility. Teams that want automated reminders can build them on top of trigger events, or
  a dedicated sweep can be added later without overloading decision escalation.

## AGENTS.md rules touched

- Add an expand-only, idempotent migration (`0003_item_due_date.sql`) keeping applied migrations
  immutable and scoping every query by `org_id`.
- Keep multi-replica discipline: no in-process timers or module state; overdue counts come from
  PostgreSQL.
- Keep tool descriptions and validation errors in English; localize all UI copy in English and
  Chinese (`zh` / `en`).
- Add a changeset for `@capybara-hq/plugin-collab`.
