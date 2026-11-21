-- Skills (spec section 18), for node-runtime.md phase 3b: the account's skills library (the user object's `skills`)
-- and each skill's files (`skill_files`, the body as bytea instead of a SQLite BLOB). A bot's own skill names its bot;
-- an app's skill its app. Files go with their skill.

CREATE TABLE skills (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  scope text NOT NULL,
  bot_id text,
  app_id text,
  updated_at bigint NOT NULL
);
CREATE INDEX skills_by_account ON skills (account_id, name);

CREATE TABLE skill_files (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  skill_id text NOT NULL REFERENCES skills (id) ON DELETE CASCADE,
  path text NOT NULL,
  body bytea NOT NULL,
  size integer NOT NULL,
  PRIMARY KEY (skill_id, path)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['skills', 'skill_files'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
