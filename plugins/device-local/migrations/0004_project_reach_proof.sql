-- Store the proof's generation separately so an old replica advancing the binding cannot
-- attach inherited proof columns to the new generation.
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS project_reach_generation text;
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS project_reach_proof text
  CHECK (project_reach_proof = 'failed');
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS project_reach_checks jsonb;
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS verified_project_reach text
  CHECK (verified_project_reach IN ('workspace', 'paths', 'machine'));
