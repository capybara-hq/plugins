SET LOCAL lock_timeout = '2s';

ALTER TABLE bindings ADD COLUMN IF NOT EXISTS destroying boolean NOT NULL DEFAULT false;

-- One identity per device, including after deletion. A replacement rotates fs_id permanently.
CREATE TABLE IF NOT EXISTS file_systems (
  device_id text PRIMARY KEY,
  org_id text NOT NULL,
  fs_id text NOT NULL UNIQUE,
  legacy boolean NOT NULL,
  deleted boolean NOT NULL
);

INSERT INTO file_systems (device_id, org_id, fs_id, legacy, deleted)
SELECT device_id, org_id, device_id, true, false FROM connections
WHERE org_id IS NOT NULL AND org_id <> ''
ON CONFLICT (device_id) DO NOTHING;

DROP POLICY IF EXISTS org_scope ON file_systems;
CREATE POLICY org_scope ON file_systems
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE file_systems ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_systems FORCE ROW LEVEL SECURITY;
