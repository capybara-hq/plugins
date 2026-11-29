-- A calendar day an item is due (no time of day, no time zone): null when it has none.
ALTER TABLE items ADD COLUMN IF NOT EXISTS due_date date;

-- The projects list counts each project's overdue open items.
CREATE INDEX IF NOT EXISTS items_org_project_due ON items (org_id, project_id, due_date)
  WHERE due_date IS NOT NULL AND closed_at IS NULL;
