SET LOCAL lock_timeout = '2s';

ALTER TABLE memory_links ADD COLUMN IF NOT EXISTS org_id text;
ALTER TABLE memory_neighbors ADD COLUMN IF NOT EXISTS org_id text;

CREATE UNIQUE INDEX IF NOT EXISTS memories_id_org_idx ON memories (id, org_id);

ALTER TABLE memory_links ADD CONSTRAINT memory_links_source_org_fkey
  FOREIGN KEY (memory_id, org_id) REFERENCES memories (id, org_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE memory_neighbors ADD CONSTRAINT memory_neighbors_source_org_fkey
  FOREIGN KEY (memory_id, org_id) REFERENCES memories (id, org_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE memory_neighbors ADD CONSTRAINT memory_neighbors_target_org_fkey
  FOREIGN KEY (neighbor_id, org_id) REFERENCES memories (id, org_id) ON DELETE CASCADE NOT VALID;

DROP POLICY IF EXISTS org_scope ON memory_links;
CREATE POLICY org_scope ON memory_links
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON memory_neighbors;
CREATE POLICY org_scope ON memory_neighbors
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
