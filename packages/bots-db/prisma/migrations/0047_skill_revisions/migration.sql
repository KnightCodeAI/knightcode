-- A skill's earlier versions: each change keeps the text it replaced (name, when to use it, steps), who made the
-- change (the owner, or a bot by id), and when the replaced text was written. The newest 20 are kept; they go with the
-- skill.
CREATE TABLE skill_revisions (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  skill_id text NOT NULL REFERENCES skills (id) ON DELETE CASCADE,
  version integer NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  written_at bigint NOT NULL,
  replaced_at bigint NOT NULL,
  replaced_by text,
  PRIMARY KEY (skill_id, version)
);

ALTER TABLE skill_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY skill_revisions_account ON skill_revisions USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY skill_revisions_system ON skill_revisions USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON skill_revisions TO bots_app;
