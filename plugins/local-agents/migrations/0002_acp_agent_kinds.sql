ALTER TABLE added_agents DROP CONSTRAINT IF EXISTS added_agents_kind_check;
ALTER TABLE added_agents ADD CONSTRAINT added_agents_kind_check
  CHECK (kind IN ('claude', 'codex', 'agy', 'copilot', 'qwen', 'kimi'));
