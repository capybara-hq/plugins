SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE memory_links VALIDATE CONSTRAINT memory_links_org_required;
ALTER TABLE memory_neighbors VALIDATE CONSTRAINT memory_neighbors_org_required;

LOCK TABLE admin_access_log, memories, memory_links, memory_neighbors, owners IN ACCESS EXCLUSIVE MODE;

ALTER TABLE memory_links ALTER COLUMN org_id SET NOT NULL;
-- capybara:allow-destructive org_id is now enforced by NOT NULL
ALTER TABLE memory_links DROP CONSTRAINT IF EXISTS memory_links_org_required;
ALTER TABLE memory_neighbors ALTER COLUMN org_id SET NOT NULL;
-- capybara:allow-destructive org_id is now enforced by NOT NULL
ALTER TABLE memory_neighbors DROP CONSTRAINT IF EXISTS memory_neighbors_org_required;

-- capybara:allow-destructive inventory assertion only; the deployment must match the reviewed RLS targets
DO $$
DECLARE
  expected text[] := ARRAY['admin_access_log', 'memories', 'memory_links', 'memory_neighbors', 'owners'];
  actual text[];
BEGIN
  SELECT array_agg(c.relname::text ORDER BY c.relname::text)
  INTO actual
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
  WHERE c.relnamespace = current_schema()::regnamespace
    AND c.relkind IN ('r', 'p')
    AND a.attname = 'org_id'
    AND a.attnum > 0
    AND NOT a.attisdropped;

  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Memory RLS table inventory mismatch. Expected %, got %', expected, actual;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id'
      AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid AND p.polname = 'org_scope'
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p')
      AND c.relname = ANY(expected)
      AND (
        c.relowner <> current_user::regrole
        OR NOT a.attnotnull
        OR p.oid IS NULL
        OR p.polcmd <> '*'
        OR NOT p.polpermissive
        OR p.polroles <> ARRAY[0::oid]
        OR pg_catalog.pg_get_expr(p.polqual, c.oid) IS DISTINCT FROM 'rls_admits(org_id)'
        OR pg_catalog.pg_get_expr(p.polwithcheck, c.oid) IS DISTINCT FROM 'rls_admits(org_id)'
        OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy other
          WHERE other.polrelid = c.oid AND other.polname <> 'org_scope'
        )
      )
  ) THEN
    RAISE EXCEPTION 'Memory RLS requires owned, non-null org_id tables with the canonical org_scope policy';
  END IF;

END
$$;

ALTER TABLE admin_access_log ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE memories ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_links ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_neighbors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE owners ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
