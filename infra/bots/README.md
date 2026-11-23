# Running Bots yourself

One Linux server with Docker runs everything: Postgres, an S3-compatible bucket (SeaweedFS), `migrate`, `api` and
`worker` from one image, and with Docker computers the `supervisor`. Railway is in `railway/README.md`.

## Install

```sh
git clone <this repository> && cd <it>
infra/bots/install.sh --origin https://bots.example.com --owner you@example.com
```

The first run writes `infra/bots/compose/.env` with random secrets and starts the stack; later runs keep the `.env` and
rebuild and restart (that is also how to upgrade, after `git pull`). Sign-ups are closed: only the owner's address can
make an account. Copy `ENCRYPTION_KEY` from the `.env` somewhere other than this server.

The owner needs a way to sign in, set in the `.env` before the next run:

- GitHub: an OAuth app with the callback `<APP_ORIGIN>/auth/github/callback`, as `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET`. Google likewise (`GOOGLE_*`, callback `/auth/google/callback`).
- Or email codes: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_API_TOKEN` (an account token scoped to Email Sending),
  with `MAIL_DOMAIN` a domain on that account.

`api` listens on `127.0.0.1:8080`. Put a TLS proxy in front of it; with Caddy, `/etc/caddy/Caddyfile`:

```
bots.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

MCP App panels are served from a second name, `sandbox-bots.example.com` by default (`SANDBOX_ORIGIN`): give it a DNS
record and the same `reverse_proxy` block.

## Computers

E2B by default (`E2B_API_KEY`). To run them on this server instead, install with `--docker-computers`: it builds the
computer image, starts the supervisor (the only service with the Docker socket) and runs `computer-firewall.sh` as root.
Each computer is a container on a network of its own; the firewall drops its new connections to private and link-local
addresses, to this host and to mail ports. Run `computer-firewall.sh` again after a reboot, or save its rules with the
distribution's iptables persistence. Docker's default address pools hold about 30 networks; for more computers, widen
`default-address-pools` in `/etc/docker/daemon.json`.

## Backup

Three things, all needed for a restore: the database, the bucket, and `infra/bots/compose/.env` (its `ENCRYPTION_KEY`
wraps every account's key; the database and files are unreadable without it). From the repository root:

```sh
compose="docker compose -f infra/bots/compose/docker-compose.yml --env-file infra/bots/compose/.env"
$compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d bots -Fc' > bots-$(date +%F).dump
$compose stop storage
docker run --rm -v knightcode-bots_storage-data:/data -v "$PWD":/backup alpine tar czf /backup/storage-$(date +%F).tgz -C /data .
$compose start storage
```

The database dump is consistent while Bots runs. The bucket copy stops `storage` for a moment, so file reads and
computer saves fail meanwhile: run it at a quiet time.

## Restore

On a fresh server with the same `.env`:

```sh
$compose up -d postgres storage
$compose run --rm migrate
$compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d bots --clean --if-exists --no-owner' < bots-<date>.dump
$compose stop storage
docker run --rm -v knightcode-bots_storage-data:/data -v "$PWD":/backup alpine sh -c 'tar xzf /backup/storage-<date>.tgz -C /data'
$compose up -d
```

`migrate` runs first so the runtime login exists for the dump's grants.
