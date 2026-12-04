SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

UPDATE memory_links l
SET org_id = m.org_id
FROM memories m
WHERE l.memory_id = m.id AND l.org_id IS NULL;

UPDATE memory_neighbors n
SET org_id = source.org_id
FROM memories source, memories target
WHERE n.memory_id = source.id AND n.neighbor_id = target.id
  AND source.org_id = target.org_id AND n.org_id IS NULL;

-- capybara:allow-destructive assertion only; do not assign a cross-org or unowned edge
DO $$
DECLARE
  unowned_links bigint;
  unresolved_neighbors bigint;
BEGIN
  SELECT count(*) INTO unowned_links FROM memory_links WHERE org_id IS NULL;
  SELECT count(*) INTO unresolved_neighbors FROM memory_neighbors WHERE org_id IS NULL;
  IF unowned_links > 0 OR unresolved_neighbors > 0 THEN
    RAISE EXCEPTION 'Memory graph has % unowned links and % unowned or cross-org neighbors. Verify the source memory and both neighbor endpoints against plugin_memory.memories (id, org_id), then repair the edges before enabling RLS',
      unowned_links, unresolved_neighbors;
  END IF;
END
$$;

ALTER TABLE memory_links VALIDATE CONSTRAINT memory_links_source_org_fkey;
ALTER TABLE memory_neighbors VALIDATE CONSTRAINT memory_neighbors_source_org_fkey;
ALTER TABLE memory_neighbors VALIDATE CONSTRAINT memory_neighbors_target_org_fkey;

ALTER TABLE memory_links ADD CONSTRAINT memory_links_org_required CHECK (org_id IS NOT NULL) NOT VALID;
ALTER TABLE memory_neighbors ADD CONSTRAINT memory_neighbors_org_required CHECK (org_id IS NOT NULL) NOT VALID;
