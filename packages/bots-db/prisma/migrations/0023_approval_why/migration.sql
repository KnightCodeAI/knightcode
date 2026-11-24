-- Why an approval waits for the owner (their mode, Auto-Review and its reason, outside text, an action that always asks,
-- a purchase), which its card says. Empty for approvals made before.
ALTER TABLE approvals ADD COLUMN why jsonb;
