-- Routines and triggers (spec section 12), for node-runtime.md phase 3b. `routines` and `routine_runs` were the bot
-- object's tables; `routine_retries` holds a failed run waiting to be tried again; `run_inputs` the routine grant an
-- admitted input carries (the bot object's table, keyed by the input's request id here, with the submission filled
-- in by whichever process admits it). `routine_triggers` routes inbound events (by kind and key) to routines before
-- the account is known, so routing reads run in the system scope; a webhook's row holds its secret's hash.
-- `source_control_installations` binds a GitHub App installation to the account whose sign-in installed it (D1's
-- `github_installations`, vendor name out of the table name).

CREATE TABLE routines (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  name text NOT NULL,
  prompt text NOT NULL,
  triggers jsonb NOT NULL,
  grant_json jsonb NOT NULL,
  active boolean NOT NULL,
  model jsonb,
  next_at bigint,
  last_run_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  made_by_bot boolean NOT NULL DEFAULT false
);
CREATE INDEX routines_by_bot ON routines (bot_id, created_at);
CREATE INDEX routines_due ON routines (next_at) WHERE active AND next_at IS NOT NULL;

CREATE TABLE routine_runs (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  routine_id text NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
  fired_at bigint NOT NULL,
  title text NOT NULL,
  started_by text NOT NULL,
  late_ms bigint NOT NULL,
  failed boolean NOT NULL DEFAULT false,
  ended_at bigint,
  stopped boolean NOT NULL DEFAULT false
);
CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, fired_at);

CREATE TABLE routine_retries (
  routine_id text PRIMARY KEY REFERENCES routines (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  failures integer NOT NULL,
  due_at bigint,
  run jsonb NOT NULL
);

CREATE TABLE run_inputs (
  request_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  submission_id text,
  grant_json jsonb,
  at bigint NOT NULL
);
CREATE INDEX run_inputs_by_bot ON run_inputs (bot_id, at);

CREATE TABLE routine_triggers (
  routine_id text NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL,
  route_key text NOT NULL,
  secret_hash text,
  PRIMARY KEY (routine_id, kind, route_key)
);
CREATE INDEX routine_triggers_route ON routine_triggers (kind, route_key);

CREATE TABLE source_control_installations (
  installation_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  PRIMARY KEY (installation_id, account_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['routines', 'routine_runs', 'routine_retries', 'run_inputs', 'routine_triggers', 'source_control_installations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
