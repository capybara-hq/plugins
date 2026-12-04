-- Runs with search_path "plugin_local_agents, public": table names carry no schema prefix.
-- Ids from the kernel (org, account, device, conversation) are stored as text. Every table has
-- org_id and account_id; every query filters both.

-- The agents a person added on one of their personal devices (the plugin page writes them); only
-- these are listed as conversation targets. `defaults`: { model?, effort?, mode? }.
CREATE TABLE IF NOT EXISTS added_agents (
  org_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('claude', 'codex', 'agy')),
  defaults jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, account_id, device_id, kind)
);

-- What the device's daemon last reported: `detect` (the agents it found) with the time it stops
-- being fresh, and `blocked` ({ code, message }: why the service could not be reached, such as
-- the owner's missing consent), null while it can be.
CREATE TABLE IF NOT EXISTS device_state (
  org_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  detect jsonb,
  detect_expires_at timestamptz,
  blocked jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, account_id, device_id)
);

-- Each added agent's own usage report as last measured, and the short hint computed from it.
CREATE TABLE IF NOT EXISTS agent_usage (
  org_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  kind text NOT NULL,
  report jsonb NOT NULL,
  hint jsonb,
  fetched_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, account_id, device_id, kind)
);

-- One asked-for background refresh per device and probe (`detect`, `usage-<kind>`) at a time,
-- across replicas: a refresh is asked again only once its claim is older than its guard.
CREATE TABLE IF NOT EXISTS refresh_claims (
  org_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  what text NOT NULL,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, account_id, device_id, what)
);

-- The external conversations this plugin serves: whose they are and on which device (a device
-- event is mirrored only into a conversation of the device's own person), how the daemon starts
-- it (`options`: { cwd, model?, effort?, mode? }), whether the daemon took the start, and the
-- last event body mirrored as (daemon epoch, id): a body the daemon sends again after a crash
-- (same epoch, id not above) is dropped; a body of another epoch (a new state directory) is not.
CREATE TABLE IF NOT EXISTS conversations (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  kind text NOT NULL,
  options jsonb NOT NULL DEFAULT '{}'::jsonb,
  started boolean NOT NULL DEFAULT false,
  frame_epoch text,
  last_frame_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, conversation_id)
);

-- Deleted conversations whose session (meta and mirrored transcript) the person's device has
-- not removed yet: the device was offline or its service could not be reached when the kernel's
-- `deleted` call came. Delivered on the next contact with that device, then removed.
CREATE TABLE IF NOT EXISTS pending_deletes (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS pending_deletes_by_device
  ON pending_deletes (org_id, account_id, device_id, created_at);

-- Use the local predicate in both single-URL and split-role deployments.
-- Ship the policies dark. A later rollout enables and forces row-level security.
CREATE OR REPLACE FUNCTION rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(pg_catalog.current_setting('capybara.rls', true), '') <> 'enforce'
      OR pg_catalog.current_setting('capybara.scope', true) = 'platform'
      OR row_org = pg_catalog.current_setting('capybara.org_id', true)
$$;

DROP POLICY IF EXISTS org_scope ON added_agents;
CREATE POLICY org_scope ON added_agents USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON device_state;
CREATE POLICY org_scope ON device_state USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON agent_usage;
CREATE POLICY org_scope ON agent_usage USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON refresh_claims;
CREATE POLICY org_scope ON refresh_claims USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON conversations;
CREATE POLICY org_scope ON conversations USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

DROP POLICY IF EXISTS org_scope ON pending_deletes;
CREATE POLICY org_scope ON pending_deletes USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
