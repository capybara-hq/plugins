SET LOCAL lock_timeout = '2s';

LOCK TABLE activity, artifacts, comments, decisions, item_links, item_types,
  item_watchers, items, project_members, projects, statuses, workflows IN ACCESS EXCLUSIVE MODE;

-- capybara:allow-destructive inventory assertion only; the deployment must match the reviewed RLS targets
DO $$
DECLARE
  expected text[] := ARRAY[
    'activity', 'artifacts', 'comments', 'decisions', 'item_links', 'item_types',
    'item_watchers', 'items', 'project_members', 'projects', 'statuses', 'workflows'
  ];
  actual text[];
BEGIN
  IF pg_catalog.to_regclass(format('%I.event_outbox', current_schema())) IS NOT NULL THEN
    RAISE EXCEPTION 'Collab event_outbox is still present. Drain it, then apply 0007_drop_legacy_delivery.sql (Collab rc.11) before enabling RLS';
  END IF;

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
    RAISE EXCEPTION 'Collab RLS table inventory mismatch. Expected %, got %', expected, actual;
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
    RAISE EXCEPTION 'Collab RLS requires owned, non-null org_id tables with the canonical org_scope policy';
  END IF;

END
$$;

ALTER TABLE activity ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE comments ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE decisions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE item_links ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE item_types ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE item_watchers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE items ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE project_members ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE projects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE statuses ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE workflows ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
