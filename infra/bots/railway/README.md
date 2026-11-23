# Bots on Railway: the personal template

A personal instance: the owner is bootstrapped by their first sign-in, sign-ups are closed, nothing sleeps, and each
service runs one replica to start. Computers run on E2B (Railway has no Docker socket for the supervisor).

Railway makes a template from a project in its dashboard (project Settings, "Generate Template from Project"), so this
file is the project to set up once; the template is generated from it. Checked against Railway's docs on 2026-11-23:
`railway.json` config files are deprecated and stop being read on 2026-12-01, and the Infrastructure as Code file
(`.railway/railway.ts`) does not yet document a Dockerfile path, generated secrets or a bucket's variables, so the
settings below are made in the dashboard.

## Services

| Service | Source | Settings |
|---|---|---|
| `Postgres` | Railway's PostgreSQL | none |
| `Bucket` | a Railway bucket | none |
| `api` | this repository | Variables below; start `node apps/bots-api/dist/main.js`; pre-deploy `node infra/bots/dist/migrate.js`; healthcheck `/readyz`; public domain; serverless off; 1 replica; draining 60 s |
| `worker` | this repository | Variables below; start `node apps/bots-worker/dist/main.js`; no public domain; serverless off; 1 replica; draining 60 s |

Both services build `infra/bots/Dockerfile` (variable `RAILWAY_DOCKERFILE_PATH`). Migrate runs before each `api`
deploy, and only there: it creates the runtime login, which two at once could race on. Railway does not order the two
services' deploys, so a release with migrations deploys `worker` after `api`.

## Variables

Shared variables (project Settings, Shared Variables), referenced by both services as `${{shared.NAME}}`:

| Variable | Value |
|---|---|
| `RAILWAY_DOCKERFILE_PATH` | `infra/bots/Dockerfile` |
| `APP_ORIGIN` | `https://${{api.RAILWAY_PUBLIC_DOMAIN}}`, or the owner's own domain |
| `SIGNUPS` | `closed` |
| `OWNER_EMAIL` | asked when deploying |
| `SESSION_SECRET` | `${{secret(64, "abcdef0123456789")}}` |
| `ENCRYPTION_KEY` | `${{secret(43, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/")}}=` (32 bytes, base64) |
| `BOTS_DB_RUNTIME_PASSWORD` | `${{secret(48, "abcdef0123456789")}}` |
| `DATABASE_URL` | `postgresql://bots_runtime:${{shared.BOTS_DB_RUNTIME_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` |
| `DATABASE_MIGRATION_URL` | `${{Postgres.DATABASE_URL}}` |
| `S3_ENDPOINT` | `${{Bucket.ENDPOINT}}` |
| `S3_REGION` | `${{Bucket.REGION}}` |
| `S3_BUCKET` | `${{Bucket.BUCKET}}` |
| `S3_ACCESS_KEY_ID` | `${{Bucket.ACCESS_KEY_ID}}` |
| `S3_SECRET_ACCESS_KEY` | `${{Bucket.SECRET_ACCESS_KEY}}` |
| `S3_PATH_STYLE` | `false` (a bucket made before Railway's virtual-hosted default says otherwise on its Credentials tab) |
| `COMPUTER_PROVIDER` | `e2b` |
| `E2B_API_KEY` | asked when deploying |

`api` also sets `PORT=8080` and `BOTS_WEB_ROOT=/app/apps/bots/web/dist`; `worker` sets nothing more. The `PG*` names are
the PostgreSQL service's variables as its Variables tab lists them; check them there when setting up.

A way to sign in has to be set too: a GitHub or Google OAuth app (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, callback
`<APP_ORIGIN>/auth/github/callback`; `GOOGLE_*` likewise), or mail (`CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_EMAIL_API_TOKEN`, `MAIL_DOMAIN`). Every other setting is optional and described in
`infra/bots/compose/.env.example`.

## Backups

Railway backs up the PostgreSQL volume from the database's Backups tab. Bucket contents are not covered by it; copy them
with any S3 tool (`rclone sync`, `aws s3 sync`) against the bucket's credentials. Keep `ENCRYPTION_KEY` somewhere other
than Railway: without it no file or secret in a restored database can be read.
