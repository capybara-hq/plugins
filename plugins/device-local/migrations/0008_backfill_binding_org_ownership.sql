SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

UPDATE bindings b
SET org_id = c.org_id
FROM connections c
WHERE b.device_id = c.device_id AND b.org_id IS NULL;

-- capybara:allow-destructive assertion only; an orphan binding has no verified organization
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM bindings WHERE org_id IS NULL) THEN
    RAISE EXCEPTION 'Device Local has orphan bindings. Repair ownership before enabling RLS';
  END IF;
END
$$;

ALTER TABLE bindings VALIDATE CONSTRAINT bindings_connection_org_fkey;
ALTER TABLE bindings ADD CONSTRAINT bindings_org_required CHECK (org_id IS NOT NULL) NOT VALID;
