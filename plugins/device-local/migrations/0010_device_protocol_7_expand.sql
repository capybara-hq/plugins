-- Device protocol 7 (expand): the machine reports its owner's consent instead of an owner
-- ceiling, and the project reach proof, the shared project directories and the device mode are
-- gone. Every machine signs in again on protocol 7 (no reader of protocol 6 is kept), so the rows
-- written for protocol 6 machines are removed: a machine's next hello writes its connection again,
-- and the kernel recreates the instance of a device whose binding is gone (a new generation is
-- bound). The code no longer reads or writes the protocol 6 columns, but they stay for replicas of
-- the previous release while it drains. The contraction is owed in the phase 2 plugins release:
-- drop bindings.project_reach_generation, project_reach_proof, project_reach_checks,
-- verified_project_reach and owner_ceiling, drop connections.shared_project_roots, owner_report
-- and mode, and make connections.consent NOT NULL.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

LOCK TABLE bindings, connections IN ACCESS EXCLUSIVE MODE;

-- capybara:allow-destructive protocol 6 bindings; no protocol 7 machine serves their generations
DELETE FROM bindings;
-- capybara:allow-destructive protocol 6 connections; their machines sign in again on protocol 7
DELETE FROM connections;

-- A protocol 7 hello names no mode: rows written from now on leave it empty.
ALTER TABLE connections ALTER COLUMN mode DROP NOT NULL;

-- The owner's consent on the machine for this connection (`MachineConsent`), as its hello and
-- later consent events reported it. A row without one reads as no hello yet.
ALTER TABLE connections ADD COLUMN IF NOT EXISTS consent jsonb;
