-- The counter counts per organization: every row names its org, and row-level security admits only
-- the rows of the org a call runs in (the kernel sets capybara.org_id for the call's org).
-- capybara:allow-destructive the deployment-wide count of earlier versions belongs to no organization; example-counter is a private reference plugin, never published, so no deployment keeps a count worth moving
DELETE FROM events;
-- capybara:allow-destructive same as above: an org-less count has no owner to move it to
DELETE FROM counters;

ALTER TABLE counters ADD COLUMN IF NOT EXISTS org_id text NOT NULL;
ALTER TABLE events ADD COLUMN IF NOT EXISTS org_id text NOT NULL;

-- One counter row per org and name
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_pkey;
ALTER TABLE counters ADD CONSTRAINT counters_pkey PRIMARY KEY (org_id, name);
CREATE INDEX IF NOT EXISTS events_org_idx ON events (org_id, at);

CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
      OR row_org = pg_catalog.current_setting('capybara.org_id', true)
$$;

DROP POLICY IF EXISTS org_scope ON counters;
CREATE POLICY org_scope ON counters USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
DROP POLICY IF EXISTS org_scope ON events;
CREATE POLICY org_scope ON events USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- The tables are empty above, so the policies can be enforced at once (no dark rollout needed)
ALTER TABLE counters ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
