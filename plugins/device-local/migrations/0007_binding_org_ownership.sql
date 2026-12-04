SET LOCAL lock_timeout = '2s';

ALTER TABLE bindings ADD COLUMN IF NOT EXISTS org_id text;

CREATE UNIQUE INDEX IF NOT EXISTS connections_device_org_idx ON connections (device_id, org_id);
ALTER TABLE bindings ADD CONSTRAINT bindings_connection_org_fkey
  FOREIGN KEY (device_id, org_id) REFERENCES connections (device_id, org_id) ON DELETE CASCADE NOT VALID;

DROP POLICY IF EXISTS org_scope ON bindings;
CREATE POLICY org_scope ON bindings
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
