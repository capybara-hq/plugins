SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

UPDATE bindings b
SET org_id = c.org_id
FROM connections c
WHERE b.device_id = c.device_id AND b.org_id IS NULL;

-- capybara:allow-destructive assertion only; an orphan binding has no verified organization
DO $$
DECLARE
  orphaned bigint;
  mismatched bigint;
BEGIN
  SELECT count(*) INTO orphaned
  FROM bindings b LEFT JOIN connections c USING (device_id)
  WHERE c.device_id IS NULL;
  IF orphaned > 0 THEN
    RAISE EXCEPTION 'Device Local has % orphan bindings. Restore a verified connection or retire the device through the supported workflow before enabling RLS', orphaned;
  END IF;

  SELECT count(*) INTO mismatched
  FROM bindings b JOIN connections c USING (device_id)
  WHERE b.org_id IS DISTINCT FROM c.org_id;
  IF mismatched > 0 THEN
    RAISE EXCEPTION 'Device Local has % mismatched bindings. Verify each device owner against its authenticated connection and repair the binding org before enabling RLS', mismatched;
  END IF;
END
$$;

ALTER TABLE bindings VALIDATE CONSTRAINT bindings_connection_org_fkey;
ALTER TABLE bindings ADD CONSTRAINT bindings_org_required CHECK (org_id IS NOT NULL) NOT VALID;
