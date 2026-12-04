SET LOCAL lock_timeout = '2s';

ALTER TABLE todos ADD COLUMN IF NOT EXISTS org_id text;

DROP POLICY IF EXISTS org_scope ON todos;
CREATE POLICY org_scope ON todos
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
