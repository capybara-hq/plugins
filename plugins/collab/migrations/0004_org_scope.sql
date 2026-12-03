-- Use the local predicate in both single-URL and split-role deployments.
-- Ship the policies dark. A later rollout enables and forces row-level security.
CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
      OR row_org = pg_catalog.current_setting('capybara.org_id', true)
$$;

DROP POLICY IF EXISTS org_scope ON projects;
CREATE POLICY org_scope ON projects USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON project_members;
CREATE POLICY org_scope ON project_members USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON workflows;
CREATE POLICY org_scope ON workflows USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON statuses;
CREATE POLICY org_scope ON statuses USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON item_types;
CREATE POLICY org_scope ON item_types USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON items;
CREATE POLICY org_scope ON items USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON item_links;
CREATE POLICY org_scope ON item_links USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON comments;
CREATE POLICY org_scope ON comments USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON activity;
CREATE POLICY org_scope ON activity USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON artifacts;
CREATE POLICY org_scope ON artifacts USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON decisions;
CREATE POLICY org_scope ON decisions USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON event_outbox;
CREATE POLICY org_scope ON event_outbox USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON item_watchers;
CREATE POLICY org_scope ON item_watchers USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
