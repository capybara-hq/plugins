SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- capybara:allow-destructive assertion only; stop before adopting a list with contradictory evidence
DO $$
DECLARE
  conflicting bigint;
BEGIN
  SELECT count(*) INTO conflicting
  FROM (
    SELECT t.conversation_id
    FROM todos t
    JOIN snapshots s USING (conversation_id)
    GROUP BY t.conversation_id, t.org_id
    HAVING count(DISTINCT s.org_id) > 1
      OR (t.org_id IS NOT NULL AND t.org_id <> min(s.org_id))
  ) AS conflicts;
  IF conflicting > 0 THEN
    RAISE EXCEPTION '% Todo lists disagree with snapshot ownership. Verify against the kernel conversation owner and repair conflicting lists or snapshots before enabling RLS', conflicting;
  END IF;
END
$$;

WITH snapshot_owners AS (
  SELECT conversation_id, min(org_id) AS org_id
  FROM snapshots
  GROUP BY conversation_id
  HAVING count(DISTINCT org_id) = 1
)
UPDATE todos t
SET org_id = s.org_id
FROM snapshot_owners s
WHERE t.conversation_id = s.conversation_id AND t.org_id IS NULL;

-- capybara:allow-destructive assertion only; missing evidence requires verified operator repair
DO $$
DECLARE
  unowned bigint;
BEGIN
  SELECT count(*) INTO unowned FROM todos WHERE org_id IS NULL;
  IF unowned > 0 THEN
    RAISE EXCEPTION '% Todo lists lack verified organization ownership. Backfill from the verified kernel conversation owner or review lists whose conversations no longer exist before enabling RLS', unowned;
  END IF;
END
$$;

ALTER TABLE todos ADD CONSTRAINT todos_org_required CHECK (org_id IS NOT NULL) NOT VALID;
