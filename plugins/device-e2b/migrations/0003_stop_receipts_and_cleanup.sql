-- Only a confirmed PUT can enter cleanup. A missing reply leaves the original
-- writer in place indefinitely. The deadline applies to repeatable sweeps only.
ALTER TABLE instances
    ADD COLUMN IF NOT EXISTS policy_cleanup boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS cleanup_until_ms bigint;

-- Preserve exact acknowledgement evidence after pruning the full command row.
-- A receipt has no TTL and is removed with the binding for the destroyed VM.
CREATE TABLE IF NOT EXISTS stop_receipts (
    endpoint text NOT NULL,
    sandbox_id text NOT NULL,
    tag text NOT NULL,
    PRIMARY KEY (endpoint, sandbox_id, tag),
    FOREIGN KEY (endpoint, sandbox_id)
      REFERENCES instances (endpoint, sandbox_id) ON DELETE CASCADE
);
ALTER TABLE stop_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE stop_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS binding_scope ON stop_receipts;
CREATE POLICY binding_scope ON stop_receipts USING (
    EXISTS (SELECT 1 FROM instances AS i
            WHERE i.endpoint = stop_receipts.endpoint AND i.sandbox_id = stop_receipts.sandbox_id)
);
