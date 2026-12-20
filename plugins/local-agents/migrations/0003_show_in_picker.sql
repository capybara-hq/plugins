-- Existing agents stay visible. Hiding an agent keeps its defaults and conversations.
ALTER TABLE added_agents ADD COLUMN IF NOT EXISTS show_in_picker boolean NOT NULL DEFAULT true;
