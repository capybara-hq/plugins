ALTER TABLE activity
  ADD CONSTRAINT collab_legacy_watcher_notices_drained
    CHECK (watcher_recipients IS NULL OR notified_at IS NOT NULL) NOT VALID;

ALTER TABLE activity VALIDATE CONSTRAINT collab_legacy_watcher_notices_drained;

ALTER TABLE decisions
  ADD CONSTRAINT collab_legacy_decision_followups_drained
    CHECK (state <> 'open' OR (notified_at IS NOT NULL AND reminded_at IS NOT NULL)) NOT VALID;

ALTER TABLE decisions VALIDATE CONSTRAINT collab_legacy_decision_followups_drained;

-- capybara:allow-destructive 0005 validated event_outbox_drained and rc.10 and later do not read or write event_outbox
DROP TABLE IF EXISTS event_outbox;

-- capybara:allow-destructive watcher notices are drained; intentionally discard undelivered rc.9 notices for assigned, handoff_unresolved and created activity because their rows cannot be distinguished from durable writes
ALTER TABLE activity
  DROP COLUMN IF EXISTS notified_at,
  DROP COLUMN IF EXISTS watcher_recipients;

-- capybara:allow-destructive legacy open decision follow-ups passed the drain guard and durable post keys retain live decision state
ALTER TABLE decisions
  DROP COLUMN IF EXISTS notified_at,
  DROP COLUMN IF EXISTS reminded_at,
  DROP COLUMN IF EXISTS escalated_at,
  DROP COLUMN IF EXISTS inbox_by_account;
