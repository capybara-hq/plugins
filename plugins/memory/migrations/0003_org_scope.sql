-- Use the local predicate in both single-URL and split-role deployments.
-- Ship the policies dark. A later rollout enables and forces row-level security.
CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
      OR row_org = pg_catalog.current_setting('capybara.org_id', true)
$$;

DROP POLICY IF EXISTS org_scope ON memories;
CREATE POLICY org_scope ON memories USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON owners;
CREATE POLICY org_scope ON owners USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON admin_access_log;
CREATE POLICY org_scope ON admin_access_log USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
