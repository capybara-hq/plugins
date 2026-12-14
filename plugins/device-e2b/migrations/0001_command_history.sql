-- Each binding comes from the kernel's create call. The database supplies the org when
-- the deployment carries a scope. Unscoped deployments still key by endpoint and VM.
CREATE TABLE IF NOT EXISTS instances (
    endpoint text NOT NULL,
    sandbox_id text NOT NULL,
    device_name text NOT NULL,
    org_id text NOT NULL DEFAULT coalesce(current_setting('capybara.org_id', true), ''),
    PRIMARY KEY (endpoint, sandbox_id),
    UNIQUE (endpoint, sandbox_id, org_id, device_name)
);

CREATE TABLE IF NOT EXISTS commands (
    endpoint text NOT NULL,
    sandbox_id text NOT NULL,
    device_name text NOT NULL,
    org_id text NOT NULL,
    tag text NOT NULL,
    started_at text,
    background boolean NOT NULL,
    disposition text NOT NULL CHECK (disposition IN ('admitted', 'pending', 'stopped')),
    PRIMARY KEY (endpoint, sandbox_id, tag),
    FOREIGN KEY (endpoint, sandbox_id, org_id, device_name)
      REFERENCES instances (endpoint, sandbox_id, org_id, device_name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS pending_commands ON commands (endpoint, sandbox_id)
    WHERE disposition = 'pending';

ALTER TABLE instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE instances FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON instances;
CREATE POLICY org_scope ON instances USING (
    coalesce(current_setting('capybara.rls', true), '') <> 'enforce'
    OR current_setting('capybara.scope', true) = 'platform'
    OR org_id = nullif(current_setting('capybara.org_id', true), '')
);

ALTER TABLE commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE commands FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON commands;
CREATE POLICY org_scope ON commands USING (
    coalesce(current_setting('capybara.rls', true), '') <> 'enforce'
    OR current_setting('capybara.scope', true) = 'platform'
    OR org_id = nullif(current_setting('capybara.org_id', true), '')
);
