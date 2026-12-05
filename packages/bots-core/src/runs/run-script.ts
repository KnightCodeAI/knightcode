// What a coding run executes on the bot's computer, as the bot's own OS user: a bash script that installs a pinned Node
// and KnightCode when they are missing, clones the repository with a token limited to it, runs KnightCode headless with
// the cloud sign-in extension, commits as the bot, pushes the branch, and reports back. Every input arrives in the
// environment; nothing secret is written into the repository, and the access token file is removed at the end.
// Copied from the Worker's coding/run-script.ts unchanged.

/** Pinned so every run is the same program; moved deliberately. */
export const CLI_VERSION = "0.23.10";
/** Ubuntu 24.04's Node (18) is too old for the CLI (22.19 or later). */
export const NODE_VERSION = "24.22.1";
export const NODE_SHA256 = "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6";
/** How long KnightCode may work before the run is stopped. */
export const CLI_TIMEOUT_SECONDS = 90 * 60;

/**
 * The CLI extension for cloud runs. For each provider the run may use it registers that built-in provider again with
 * one change: refreshing the sign-in asks KnightCode Bots for a fresh access token instead of using a refresh token,
 * which never leaves the server. Request headers still come from the provider's own `toAuth`, so a subscription
 * sign-in works exactly as it does on the owner's machine. However many runs use one sign-in, the server refreshes it
 * once, under its lock.
 */
export const CLOUD_AUTH_EXTENSION = [
	"// KnightCode Bots: sign-ins for cloud coding runs. Written by the server for this run; removed with it.",
	'import { builtinProviders } from "@knightcode/ai/providers/all";',
	"",
	"const api = process.env.KC_API;",
	"const token = process.env.KC_RUN_TOKEN;",
	'const wanted = new Set((process.env.KC_PROVIDERS || "").split(",").filter(Boolean));',
	"",
	"async function fromKnightCodeBots(providerId, signal) {",
	'	const response = await fetch(api + "/api/coding/credential", {',
	'		method: "POST",',
	'		headers: { authorization: "Bearer " + token, "content-type": "application/json" },',
	"		body: JSON.stringify({ provider: providerId }),",
	"		signal,",
	"	});",
	'	if (!response.ok) throw new Error("KnightCode Bots did not hand over the " + providerId + " sign-in (" + response.status + ").");',
	"	const credential = await response.json();",
	'	return { ...credential, type: "oauth", refresh: "knightcode-bots" };',
	"}",
	"",
	"export default function knightcodeBotsCloudAuth(knightcode) {",
	"	if (!api || !token) return;",
	"	for (const provider of builtinProviders()) {",
	"		const oauth = provider.auth && provider.auth.oauth;",
	"		if (!oauth || !wanted.has(provider.id)) continue;",
	"		knightcode.registerProvider({",
	"			...provider,",
	"			auth: {",
	"				...provider.auth,",
	"				oauth: {",
	"					name: oauth.name,",
	"					isSubscription: oauth.isSubscription,",
	'					login: async () => { throw new Error("This sign-in is managed in KnightCode Bots settings."); },',
	"					refresh: (_credential, signal) => fromKnightCodeBots(provider.id, signal),",
	"					toAuth: (credential) => oauth.toAuth(credential),",
	"				},",
	"			},",
	"		});",
	"	}",
	"}",
	"",
].join("\n");

/** What KnightCode is told about working unattended for a bot. */
export function runRules(input: { botName: string; branch: string }): string {
	return [
		`You are working unattended on ${input.botName}'s cloud computer, for its owner. Nobody can answer questions during this run.`,
		`The repository is checked out on branch ${input.branch}. Make the requested change, run the project's tests or checks when it has them, and commit your work with clear messages.`,
		"Do not push, switch branches, rewrite history or change the git identity, and do not add Co-Authored-By or any other attribution trailers to commit messages: the commits are made in the bot's own name.",
		"When you finish, the branch is pushed and the pull request is opened for you: a request to open one is done by finishing, so do not try it and do not report it as left undone.",
		"Finish with a short summary of what you changed, how you checked it, and anything left to do. It becomes the pull request's description.",
	].join("\n");
}

/** The bash script. Bash's own `${...}` is escaped here as `\${...}`; there are no backslashes in it. */
export const RUN_SCRIPT = `set -uo pipefail
umask 077
KC_HOME="$HOME/.knightcode-cloud"
RUN="$KC_HOME/runs/$KC_RUN_ID"
mkdir -p "$RUN"
echo $$ > "$RUN/pid"
LOG="$RUN/run.log"
exec >>"$LOG" 2>&1
reported=""

report() {
	python3 - "$1" "\${2:-}" "\${3:-}" "\${4:-}" > "$RUN/status.json" <<'PY'
import json, os, sys
state, summary_file, error, title = (sys.argv[1:5] + [""])[:4]
body = {"state": state, "branch": os.environ["KC_BRANCH"]}
if title:
    body["title"] = title[:200]
if summary_file:
    try:
        body["summary"] = open(summary_file, encoding="utf-8", errors="replace").read()[-6000:]
    except OSError:
        pass
if error:
    body["error"] = error[-2000:]
print(json.dumps(body))
PY
	if curl -fsS -m 60 --retry 3 -X POST "$KC_API/api/coding/status" -H "authorization: Bearer $KC_RUN_TOKEN" -H "content-type: application/json" --data-binary "@$RUN/status.json" >/dev/null; then
		reported="$1"
	fi
}
fail() {
	report failed "" "$1"
	reported=failed
	exit 1
}
finish() {
	rm -f "$RUN/agent/auth.json" "$RUN/status.json"
	case "$reported" in
	pushed | no_changes | failed | stopped) ;;
	*) report failed "" "The run ended early. $(tail -c 1200 "$LOG")" ;;
	esac
}
trap finish EXIT
trap 'reported=stopped; exit 143' TERM INT

report running

# Node: the computer's own when it is new enough, else a pinned, checksummed download kept for later runs.
NODE_BIN=""
if [ -x /opt/knightcode-cloud/node/bin/node ]; then
	NODE_BIN=/opt/knightcode-cloud/node/bin
elif command -v node >/dev/null && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)'; then
	NODE_BIN="$(dirname "$(command -v node)")"
else
	NODE_DIR="$KC_HOME/node-v$KC_NODE_VERSION"
	if [ ! -x "$NODE_DIR/bin/node" ]; then
		tmp="$(mktemp -d)"
		curl -fsSL -m 600 -o "$tmp/node.tar.xz" "https://nodejs.org/dist/v$KC_NODE_VERSION/node-v$KC_NODE_VERSION-linux-x64.tar.xz" || fail "Could not download Node."
		echo "$KC_NODE_SHA256  $tmp/node.tar.xz" | sha256sum -c - >/dev/null || fail "The Node download did not match its checksum."
		mkdir -p "$NODE_DIR" && tar -xJf "$tmp/node.tar.xz" -C "$NODE_DIR" --strip-components=1 || fail "Could not unpack Node."
		rm -rf "$tmp"
	fi
	NODE_BIN="$NODE_DIR/bin"
fi
export PATH="$NODE_BIN:$PATH"

# KnightCode: the computer image's copy when it has this version, else installed once for this bot.
CLI="/opt/knightcode-cloud/cli-$KC_CLI_VERSION/bin/knightcode"
if [ ! -x "$CLI" ]; then
	CLI_DIR="$KC_HOME/cli-$KC_CLI_VERSION"
	if [ ! -x "$CLI_DIR/bin/knightcode" ]; then
		npm install -g --prefix "$CLI_DIR" --no-fund --no-audit "@knightcodeai/cli@$KC_CLI_VERSION" || fail "Could not install KnightCode $KC_CLI_VERSION."
	fi
	CLI="$CLI_DIR/bin/knightcode"
fi

# The repository, with the token sent as a header on each call (never stored in .git/config).
AUTH="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$KC_GIT_TOKEN" | base64 -w0)"
git_auth() { git -c "http.https://github.com/.extraheader=$AUTH" "$@"; }
rm -rf "$RUN/repo"
git_auth clone --quiet --depth 1 --single-branch --branch "$KC_BASE" "https://github.com/$KC_REPO.git" "$RUN/repo" || fail "Could not clone $KC_REPO."
cd "$RUN/repo" || fail "The clone is missing."
git checkout --quiet -b "$KC_BRANCH" || fail "Could not create the branch $KC_BRANCH."
git config user.name "$KC_GIT_NAME"
git config user.email "$KC_GIT_EMAIL"
export GIT_AUTHOR_NAME="$KC_GIT_NAME" GIT_AUTHOR_EMAIL="$KC_GIT_EMAIL" GIT_COMMITTER_NAME="$KC_GIT_NAME" GIT_COMMITTER_EMAIL="$KC_GIT_EMAIL"
start="$(git rev-parse HEAD)"

# KnightCode's own folder for this run: the extension, and sign-ins that expire at once so the first request asks
# KnightCode Bots for a fresh token.
export KNIGHTCODE_CODING_AGENT_DIR="$RUN/agent"
mkdir -p "$KNIGHTCODE_CODING_AGENT_DIR"
printf '%s' "$KC_EXTENSION" > "$RUN/cloud-auth.ts"
python3 - > "$KNIGHTCODE_CODING_AGENT_DIR/auth.json" <<'PY'
import json, os
providers = [p for p in os.environ["KC_PROVIDERS"].split(",") if p]
print(json.dumps({p: {"type": "oauth", "access": "", "refresh": "knightcode-bots", "expires": 0} for p in providers}))
PY

# The agent never sees the repository token or this script.
env -u KC_GIT_TOKEN -u KC_SCRIPT -u KC_EXTENSION timeout --kill-after=60 "$KC_TIMEOUT" "$CLI" -p --no-session \
	--model "$KC_MODEL" \${KC_THINKING:+--thinking "$KC_THINKING"} \
	-e "$RUN/cloud-auth.ts" --append-system-prompt "$KC_RULES" "$KC_TASK" </dev/null >"$RUN/reply.txt" 2>"$RUN/cli.err"
code=$?
if [ "$code" -ne 0 ]; then
	fail "KnightCode stopped (exit $code). $(tail -c 1200 "$RUN/cli.err")"
fi

git add -A
if ! git diff --cached --quiet; then
	git commit --quiet -m "$KC_COMMIT_TITLE" -m "$KC_COMMIT_BODY" || fail "Could not commit the change."
fi
if [ "$(git rev-list --count "$start..HEAD")" = "0" ]; then
	report no_changes "$RUN/reply.txt"
	exit 0
fi
git_auth push --quiet origin "HEAD:refs/heads/$KC_BRANCH" || fail "Could not push $KC_BRANCH to $KC_REPO."
report pushed "$RUN/reply.txt" "" "$(git log --reverse --format=%s "$start..HEAD" | head -n 1)"
`;

/** A branch name from the task: readable, and unique to the run. */
export function branchFor(task: string, runId: string): string {
	const words = task
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return `knightcode/${words || "change"}-${runId.slice(-6)}`;
}

/** The commit and pull-request title: the task's first line, kept short. */
export function titleFor(task: string): string {
	const line = task.split("\n")[0]!.trim().replace(/\s+/g, " ");
	return line.length > 72 ? `${line.slice(0, 71)}…` : line || "Change by KnightCode";
}
