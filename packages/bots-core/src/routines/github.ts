// GitHub through the "KnightCode Bots" GitHub App (spec section 12): signed webhook events for pull requests, reviews,
// comments, issues and CI, filtered by repository, event, branch and (optionally) the GitHub users who acted. An
// installation is bound to the account whose GitHub sign-in installed it; its events reach only that account's
// routines. Copied from the Worker's routines/github-app.ts (eventName, describe, recordInstallation, the adapter's
// verify and matches); its edges changed from `env` and D1 to arguments and `Sql`. Posting as the app is the
// source-control provider's (bots-adapters). A pull request a coding run opened, merged or closed, names the bot whose
// card says so (`codingPull`).
import type { Trigger } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { hmacHex, sameSignature } from "../channels/slack-events.ts";
import { markedBot } from "../runs/coding-runs.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

// GitHub's payloads, read field by field below (trust boundary: the signed webhook).
type Payload = Record<string, any>;

/** Our event names for GitHub's (event header + action). */
export function eventName(event: string, payload: Payload): string | undefined {
	const action = payload.action as string | undefined;
	switch (event) {
		case "pull_request":
			if (action === "opened") return "pr.opened";
			if (action === "synchronize") return "pr.pushed";
			if (action === "closed") return payload.pull_request?.merged ? "pr.merged" : "pr.closed";
			if (action === "review_requested") return "pr.review_requested";
			return undefined;
		case "pull_request_review":
			if (action !== "submitted") return undefined;
			if (payload.review?.state === "approved") return "pr.approved";
			if (payload.review?.state === "changes_requested") return "pr.changes_requested";
			return "pr.reviewed";
		case "pull_request_review_comment":
			return action === "created" ? "pr.inline_comment" : undefined;
		case "pull_request_review_thread":
			return action === "resolved"
				? "pr.thread_resolved"
				: action === "unresolved"
					? "pr.thread_unresolved"
					: undefined;
		case "issue_comment":
			if (action !== "created") return undefined;
			return payload.issue?.pull_request ? "pr.comment" : "issue.comment";
		case "issues":
			return action === "opened" ? "issue.opened" : action === "assigned" ? "issue.assigned" : undefined;
		case "check_suite":
			if (action !== "completed") return undefined;
			return payload.check_suite?.conclusion === "success" ? "ci.passed" : "ci.failed";
		default:
			return undefined;
	}
}

function describe(name: string, payload: Payload): { title: string; text: string; branch?: string; user?: string } {
	const repo = payload.repository?.full_name as string;
	const pr = payload.pull_request ?? (payload.issue?.pull_request ? payload.issue : undefined);
	const issue = payload.issue;
	const user = (payload.sender?.login as string | undefined) ?? undefined;
	const branch = (payload.pull_request?.base?.ref ?? payload.check_suite?.head_branch) as string | undefined;
	const number = pr?.number ?? issue?.number;
	const title = `${name} ${number ? `#${number} ` : ""}in ${repo}`;
	const body = [
		`event: ${name}`,
		`repository: ${repo}`,
		number ? `number: ${number}` : undefined,
		(pr?.title ?? issue?.title) ? `title: ${pr?.title ?? issue?.title}` : undefined,
		user ? `by: ${user}` : undefined,
		branch ? `branch: ${branch}` : undefined,
		payload.comment?.body ? `comment:\n${payload.comment.body}` : undefined,
		payload.review?.body ? `review:\n${payload.review.body}` : undefined,
		pr?.body ? `description:\n${pr.body}` : issue?.body ? `description:\n${issue.body}` : undefined,
		(pr?.html_url ?? issue?.html_url) ? `url: ${pr?.html_url ?? issue?.html_url}` : undefined,
	].filter(Boolean);
	return { title, text: body.join("\n"), ...(branch ? { branch } : {}), ...(user ? { user } : {}) };
}

/** What a genuine GitHub delivery is: an installation change, a routine event, or nothing for routines. */
export type GithubDelivery =
	| { kind: "installation"; action: string; installation: string; senderId?: string }
	| {
			kind: "event";
			event: TriggerEvent;
			/** A pull request a bot's coding run opened was merged or closed. */
			codingPull?: { botId: string; installation: string; repo: string; number: number; merged: boolean };
	  }
	| { kind: "none" };

/**
 * A GitHub App delivery, when its signature is good (trust boundary: the hook); undefined when it is not genuine. The
 * app's own comment (a routine's reply) starts nothing: a routine on "PR comment" would answer itself for ever.
 */
export async function githubDelivery(
	input: { event: string; signature: string; raw: string },
	app: { webhookSecret: string | undefined; appId: string | undefined },
): Promise<GithubDelivery | undefined> {
	if (!app.webhookSecret || !input.signature.startsWith("sha256=")) return undefined;
	if (!sameSignature(input.signature.slice(7), await hmacHex(app.webhookSecret, input.raw))) return undefined;
	const payload = JSON.parse(input.raw) as Payload;
	if (input.event === "installation") {
		const installation = String(payload.installation?.id ?? "");
		if (!installation) return { kind: "none" };
		return {
			kind: "installation",
			action: String(payload.action ?? ""),
			installation,
			...(payload.sender?.id !== undefined ? { senderId: String(payload.sender.id) } : {}),
		};
	}
	const name = eventName(input.event, payload);
	const repo = payload.repository?.full_name as string | undefined;
	if (!name || !repo) return { kind: "none" };
	if (app.appId && String(payload.comment?.performed_via_github_app?.id ?? "") === app.appId) return { kind: "none" };
	const { title, text, branch, user } = describe(name, payload);
	const botId =
		name === "pr.merged" || name === "pr.closed" ? markedBot(String(payload.pull_request?.body ?? "")) : undefined;
	const number = Number(payload.pull_request?.number);
	return {
		kind: "event",
		...(botId && Number.isInteger(number)
			? {
					codingPull: {
						botId,
						installation: String(payload.installation?.id ?? ""),
						repo,
						number,
						merged: name === "pr.merged",
					},
				}
			: {}),
		event: {
			kind: "github",
			routeKey: repo.toLowerCase(),
			title,
			text: asOutsideText("GitHub", text),
			fields: { event: name, branch, user, installation: String(payload.installation?.id ?? "") },
		},
	};
}

/**
 * Binds an installation to the account whose GitHub sign-in installed it (created), or drops it (deleted). Runs in the
 * system scope: the delivery names a GitHub user, not an account.
 */
export async function recordInstallation(
	sql: Sql,
	delivery: Extract<GithubDelivery, { kind: "installation" }>,
): Promise<void> {
	if (delivery.action === "deleted") {
		await sql.query("DELETE FROM source_control_installations WHERE installation_id = $1", [delivery.installation]);
		return;
	}
	if (delivery.action !== "created" || delivery.senderId === undefined) return;
	await sql.query(
		"INSERT INTO source_control_installations (installation_id, account_id) SELECT $1, account_id FROM identities WHERE provider = 'github' AND subject = $2 ON CONFLICT DO NOTHING",
		[delivery.installation, delivery.senderId],
	);
}

export const githubMatches: TriggerMatch<"github"> = (trigger: Extract<Trigger, { kind: "github" }>, event) => {
	if (trigger.repo.toLowerCase() !== event.routeKey) return false;
	if (!trigger.events.includes(event.fields.event ?? "")) return false;
	if (trigger.branch && event.fields.branch !== trigger.branch) return false;
	if (trigger.users?.length && !trigger.users.some((user) => user.toLowerCase() === event.fields.user?.toLowerCase()))
		return false;
	return true;
};
