SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- capybara:allow-destructive assertion only; stop before adopting a list with contradictory evidence
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM todos t
    JOIN snapshots s USING (conversation_id)
    GROUP BY t.conversation_id, t.org_id
    HAVING count(DISTINCT s.org_id) > 1
      OR (t.org_id IS NOT NULL AND t.org_id <> min(s.org_id))
  ) THEN
    RAISE EXCEPTION 'Todo lists disagree with snapshot ownership. Repair before enabling RLS';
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
BEGIN
  IF EXISTS (SELECT 1 FROM todos WHERE org_id IS NULL) THEN
    RAISE EXCEPTION 'Todo lists lack verified organization ownership. Repair before enabling RLS';
  END IF;
END
$$;

ALTER TABLE todos ADD CONSTRAINT todos_org_required CHECK (org_id IS NOT NULL) NOT VALID;
