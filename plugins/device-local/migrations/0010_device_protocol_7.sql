-- Device protocol 7: the machine reports its owner's consent instead of an owner ceiling, and
-- the project reach proof, the shared project directories and the device mode are gone. Every
-- machine signs in again on protocol 7 (no reader of protocol 6 is kept), so the rows written for
-- protocol 6 machines are removed: a machine's next hello writes its connection again, and the
-- kernel recreates the instance of a device whose binding is gone (a new generation is bound).
SET LOCAL lock_timeout = '2s';

-- capybara:allow-destructive protocol 6 bindings; no protocol 7 machine serves their generations
DELETE FROM bindings;
-- capybara:allow-destructive protocol 6 connections; their machines sign in again on protocol 7
DELETE FROM connections;

-- capybara:allow-destructive the project reach proof (0004) left with protocol 6
ALTER TABLE bindings DROP COLUMN IF EXISTS project_reach_generation;
-- capybara:allow-destructive the project reach proof (0004) left with protocol 6
ALTER TABLE bindings DROP COLUMN IF EXISTS project_reach_proof;
-- capybara:allow-destructive the project reach proof (0004) left with protocol 6
ALTER TABLE bindings DROP COLUMN IF EXISTS project_reach_checks;
-- capybara:allow-destructive the project reach proof (0004) left with protocol 6
ALTER TABLE bindings DROP COLUMN IF EXISTS verified_project_reach;
-- capybara:allow-destructive a protocol 7 binding answer carries no owner ceiling
ALTER TABLE bindings DROP COLUMN IF EXISTS owner_ceiling;
-- capybara:allow-destructive protocol 7 reports no shared project directories (0002)
ALTER TABLE connections DROP COLUMN IF EXISTS shared_project_roots;
-- capybara:allow-destructive the owner ceiling report gave way to the machine consent
ALTER TABLE connections DROP COLUMN IF EXISTS owner_report;
-- capybara:allow-destructive a protocol 7 hello names no mode (capybara-device dropped docker mode)
ALTER TABLE connections DROP COLUMN IF EXISTS mode;

-- The owner's consent on the machine for this connection (`MachineConsent`), as its hello and
-- later consent events reported it. The table is empty here, so the column needs no default.
ALTER TABLE connections ADD COLUMN IF NOT EXISTS consent jsonb NOT NULL;
