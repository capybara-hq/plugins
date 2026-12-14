-- A retiring row reserves the VM without making it usable. Only an authorized
-- create may finish the cold transition and supply a trusted device name.
ALTER TABLE instances
    ADD COLUMN IF NOT EXISTS lifecycle text NOT NULL DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS cold_through_ms bigint NOT NULL DEFAULT -1,
    ADD COLUMN IF NOT EXISTS watermark_ms bigint NOT NULL DEFAULT -1,
    ADD COLUMN IF NOT EXISTS policy_ticket text,
    ADD COLUMN IF NOT EXISTS policy_value text,
    ADD COLUMN IF NOT EXISTS policy_writer text;

-- A request can reach envd while its replica is disappearing. A launch lease
-- only orders retries. The persistent VM handshake still controls execution.
ALTER TABLE commands
    ADD COLUMN IF NOT EXISTS issued_ms bigint,
    ADD COLUMN IF NOT EXISTS request_hash text,
    ADD COLUMN IF NOT EXISTS launch_owner text,
    ADD COLUMN IF NOT EXISTS launch_until_ms bigint,
    ADD COLUMN IF NOT EXISTS launched_at text,
    ADD COLUMN IF NOT EXISTS finished boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS retain_until_ms bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS command_expiry ON commands (endpoint, sandbox_id, issued_ms)
    WHERE finished OR disposition = 'stopped';

-- A platform repair must never reserve a previously unbound VM in an empty org.
DROP POLICY IF EXISTS require_binding_org ON instances;
CREATE POLICY require_binding_org ON instances AS RESTRICTIVE FOR INSERT WITH CHECK (
    coalesce(current_setting('capybara.rls', true), '') <> 'enforce'
    OR (current_setting('capybara.scope', true) = 'org' AND org_id <> '')
);
