-- Proof is scoped to the current binding. An unanswered admission stays closed across replicas.
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS project_reach_proof text
  CHECK (project_reach_proof IN ('pending', 'failed'));
ALTER TABLE bindings ADD COLUMN IF NOT EXISTS verified_project_reach text
  CHECK (verified_project_reach IN ('workspace', 'paths', 'machine'));
