#!/bin/sh
# Installs KnightCode Bots on this Linux server with Docker Compose, from this checkout:
#   infra/bots/install.sh --origin https://bots.example.com --owner you@example.com [--docker-computers]
# The first run writes infra/bots/compose/.env from .env.example with random secrets and the owner's address (sign-ups
# closed: only that address can make an account). A later run keeps the .env as it is and rebuilds and restarts.
# --docker-computers runs each bot's computer as a container here (the computer image, the supervisor and the host
# firewall, which needs root) instead of on E2B.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
compose_dir="$here/compose"
env_file="$compose_dir/.env"
origin=""
owner=""
docker_computers=false

usage() {
	sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
	exit "${1:-0}"
}

while [ $# -gt 0 ]; do
	case "$1" in
	--origin) origin=${2:?--origin needs a value}; shift 2 ;;
	--owner) owner=${2:?--owner needs a value}; shift 2 ;;
	--docker-computers) docker_computers=true; shift ;;
	-h | --help) usage ;;
	*) echo "unknown option: $1" >&2; usage 1 ;;
	esac
done

command -v docker >/dev/null || { echo "Docker is not installed: https://docs.docker.com/engine/install/" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is not installed" >&2; exit 1; }

# Random bytes as hex or base64, from the kernel.
hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
base64_bytes() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

# Sets KEY=value in the .env, in place of the line .env.example has for it.
set_key() {
	awk -v key="$1" -v value="$2" 'BEGIN { done = 0 }
		index($0, key "=") == 1 { print key "=" value; done = 1; next }
		{ print }
		END { if (!done) print key "=" value }' "$env_file" >"$env_file.tmp"
	mv "$env_file.tmp" "$env_file"
}

if [ -f "$env_file" ]; then
	echo "Keeping $env_file (delete it to start over; the database and files keep the old secrets)."
else
	[ -n "$origin" ] || { echo "--origin is required on the first run (the address people open, https://...)" >&2; exit 1; }
	[ -n "$owner" ] || { echo "--owner is required on the first run (the email address that signs in)" >&2; exit 1; }
	umask 077
	cp "$compose_dir/.env.example" "$env_file"
	set_key APP_ORIGIN "$origin"
	set_key SIGNUPS closed
	set_key OWNER_EMAIL "$owner"
	set_key BOTS_DB_OWNER_PASSWORD "$(hex 24)"
	set_key BOTS_DB_RUNTIME_PASSWORD "$(hex 24)"
	set_key SESSION_SECRET "$(hex 32)"
	set_key ENCRYPTION_KEY "$(base64_bytes 32)"
	set_key S3_SECRET_ACCESS_KEY "$(hex 24)"
	set_key COMPUTER_SUPERVISOR_TOKEN "$(hex 24)"
	set_key INBOUND_MAIL_SECRET "$(hex 32)"
	if [ "$docker_computers" = true ]; then set_key COMPUTER_PROVIDER docker; fi
	echo "Wrote $env_file. Copy ENCRYPTION_KEY somewhere safe: without it no file or secret can be read again."
fi

cd "$repo"
compose="docker compose -f $compose_dir/docker-compose.yml --env-file $env_file"
if [ "$docker_computers" = true ]; then
	docker build -f apps/bots/computer/Dockerfile -t knightcode-computer:local .
	$compose --profile docker-computers up -d --build
	if [ "$(id -u)" = 0 ]; then
		sh "$here/computer-firewall.sh"
	else
		sudo sh "$here/computer-firewall.sh"
	fi
else
	$compose up -d --build
fi

value_of() { sed -n "s/^$1=//p" "$env_file" | tail -n 1; }
port=$(value_of BOTS_API_PORT)
echo "Bots is starting on 127.0.0.1:${port:-8080}. Put a TLS proxy in front of it for $(value_of APP_ORIGIN)"
echo "(infra/bots/README.md has a Caddy example)."
if [ -z "$(value_of GITHUB_CLIENT_ID)$(value_of GOOGLE_CLIENT_ID)$(value_of CLOUDFLARE_EMAIL_API_TOKEN)" ]; then
	echo "No way to sign in is set up yet: add a GitHub or Google OAuth app, or the mail settings, to $env_file"
	echo "and run this again. infra/bots/README.md lists them."
fi
