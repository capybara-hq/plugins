-- Every connection must carry the organization authenticated by the kernel.
ALTER TABLE connections ADD CONSTRAINT connections_require_authenticated_org
  CHECK (org_id IS NOT NULL) NOT VALID;
ALTER TABLE connections VALIDATE CONSTRAINT connections_require_authenticated_org;
ALTER TABLE connections ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_require_authenticated_org;
