-- The runtime role and the row-level security settings every later table uses.
--
-- Migrations run as the owner role (DATABASE_MIGRATION_URL). The services connect with DATABASE_URL, a login that
-- `migrate` makes a member of bots_app: data access on the app tables only, no CREATE, no superuser, no BYPASSRLS.
-- A table holding account data enables row-level security with two policies:
--   <table>_account: rows of the account set for this transaction (`SET LOCAL app.account_id`);
--   <table>_system:  the audited system scope (`SET LOCAL app.system = 'on'`, see src/scope.ts).
-- With neither setting a query sees no rows and writes are refused.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bots_app') THEN
    BEGIN
      CREATE ROLE bots_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
    EXCEPTION
      -- Roles belong to the server, not one database: another database migrating at the same time may create it first.
      WHEN duplicate_object OR unique_violation THEN NULL;
      WHEN insufficient_privilege THEN
      RAISE WARNING 'Cannot create role bots_app (the migration role lacks CREATEROLE). Create it NOLOGIN NOBYPASSRLS, then run migrate again.';
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bots_app') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO bots_app', current_database());
    GRANT USAGE ON SCHEMA public TO bots_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bots_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO bots_app;
  END IF;
END $$;

-- PostgreSQL 15 and later already deny this; older servers let every role create objects.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- The account a transaction acts for, or none. Policies compare account_id with this.
CREATE FUNCTION app_account_id() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.account_id', true), '') $$;

-- Whether the transaction runs in the audited system scope.
CREATE FUNCTION app_system() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(current_setting('app.system', true), '') = 'on' $$;

