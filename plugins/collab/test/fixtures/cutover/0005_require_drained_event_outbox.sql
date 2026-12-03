-- The migrator runs this transaction in platform scope. Fence old writers before validating.
ALTER TABLE event_outbox
  ADD CONSTRAINT event_outbox_drained
    CHECK (emitted_at IS NOT NULL AND failed_at IS NULL) NOT VALID;

ALTER TABLE event_outbox VALIDATE CONSTRAINT event_outbox_drained;
