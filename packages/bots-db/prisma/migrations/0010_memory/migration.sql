-- Memory (spec section 6), for node-runtime.md phase 3b. A bot's notes, with Postgres full-text search in place of the
-- bot object's FTS5 table (a generated tsvector with a GIN index, the 'simple' configuration so words match as typed,
-- as FTS5's default tokenizer did); one version counter per bot (`notes_state`), so a deleted and rewritten note never
-- reuses a version still in a prompt; embeddings kept as JSON text (no pgvector in this work). `open_work` is the
-- bot's task list; `memory_dream_state` the daily consolidation's clock; `history_search` the keyword index over the
-- bot's old messages (FTS5's history_fts), filled lazily up to `history_search_state.indexed`. Shared memory is an
-- account document ("shared-memory"), as on the Worker.

CREATE TABLE notes (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  type text NOT NULL,
  body text NOT NULL,
  version bigint NOT NULL,
  evergreen boolean NOT NULL DEFAULT false,
  outside boolean NOT NULL DEFAULT false,
  pending boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', name || ' ' || description || ' ' || body)) STORED,
  PRIMARY KEY (bot_id, name)
);
CREATE INDEX notes_search ON notes USING gin (search);

CREATE TABLE notes_state (
  bot_id text PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  version bigint NOT NULL
);

CREATE TABLE note_vectors (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  name text NOT NULL,
  version bigint NOT NULL,
  model text NOT NULL,
  vector text NOT NULL,
  PRIMARY KEY (bot_id, name)
);

CREATE TABLE open_work (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  text text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL
);
CREATE INDEX open_work_by_bot ON open_work (bot_id, created_at);

CREATE TABLE memory_dream_state (
  bot_id text PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  last_at bigint NOT NULL,
  runs integer NOT NULL
);

CREATE TABLE history_search (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  entry bigint NOT NULL,
  role text NOT NULL,
  at bigint NOT NULL,
  text text NOT NULL,
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
  PRIMARY KEY (bot_id, entry)
);
CREATE INDEX history_search_terms ON history_search USING gin (search);

CREATE TABLE history_search_state (
  bot_id text PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  indexed bigint NOT NULL
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notes', 'notes_state', 'note_vectors', 'open_work', 'memory_dream_state', 'history_search', 'history_search_state'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
