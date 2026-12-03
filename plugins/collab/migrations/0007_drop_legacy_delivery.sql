-- capybara:allow-destructive the previous release fenced all old workers and validated event_outbox_drained
DROP TABLE IF EXISTS event_outbox;

-- capybara:allow-destructive the previous release stages notices with their activity and no longer reads delivery flags
ALTER TABLE activity
  DROP COLUMN IF EXISTS notified_at,
  DROP COLUMN IF EXISTS watcher_recipients;

-- capybara:allow-destructive the previous release uses decision generations and durable effects instead of delivery flags
ALTER TABLE decisions
  DROP COLUMN IF EXISTS notified_at,
  DROP COLUMN IF EXISTS reminded_at,
  DROP COLUMN IF EXISTS escalated_at,
  DROP COLUMN IF EXISTS inbox_by_account;
