-- A skill only the owner starts: its SKILL.md said disable-model-invocation, or the owner set it. Bots see it listed
-- and use it only when the owner asks for it by name.
ALTER TABLE skills ADD COLUMN owner_only boolean NOT NULL DEFAULT false;
