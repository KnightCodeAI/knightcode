-- Pages (spec section 19), for node-runtime.md phase 3b: the account's pages (the user object's `pages`), every
-- version of each (`page_versions`), and the links pages are shared by (D1's `shared_pages`, read by token before an
-- account is known: the system scope). A page's blocks are JSON; versions and links go with their page.

CREATE TABLE pages (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  title text NOT NULL,
  icon text,
  owner_bot text NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  version integer NOT NULL,
  blocks jsonb NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX pages_by_account ON pages (account_id, pinned DESC, updated_at DESC);

CREATE TABLE page_versions (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  page_id text NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  version integer NOT NULL,
  title text NOT NULL,
  blocks jsonb NOT NULL,
  author text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (page_id, version)
);

CREATE TABLE shared_pages (
  token text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  page_id text NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  UNIQUE (account_id, page_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pages', 'page_versions', 'shared_pages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
