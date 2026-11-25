// Outward actions as tools (spec sections 13 and 24): each one is recorded, then decided by the approval policy (mode,
// allow and block lists, the outside mark and the routine's grant). A refused action stops; one that needs the owner
// becomes an approval card while the bot carries on; one allowed is delivered through its adapter. Copied from the
// Worker's bot/action-tools.ts; `Gate` takes the options the Worker's #gate took.
import { defineTool } from "@knightcode/durable";
import { num, obj, opt, str } from "@knightcode/schema";
import type { ActionIntent, ActionState } from "./actions.ts";
import { APPROVAL_WAITING } from "../threads/model-reply.ts";

export type GateResult =
	| { decision: "refuse"; reason: string }
	| { decision: "ask"; approvalId: string }
	| { decision: "run"; actionId: string; state: ActionState };

/** `alwaysAsk`: show the owner the full change in any mode (an app tool from its panel, say). */
export type Gate = (intent: ActionIntent, options?: { alwaysAsk?: boolean }) => Promise<GateResult>;

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** What the bot is told about its action. */
const DONE = "Done.";
const QUEUED = "Queued for delivery.";

/** A gated action's own replies, word for word; outside text never reaches them. */
export const OWN_GATE_REPLIES: readonly string[] = [APPROVAL_WAITING, DONE, QUEUED];

export function gateMessage(result: GateResult): { text: string; isError: boolean } {
	switch (result.decision) {
		case "refuse":
			return { text: `Not done: ${result.reason}`, isError: true };
		case "ask":
			return {
				text: APPROVAL_WAITING,
				isError: false,
			};
		case "run":
			return result.state === "sent" || result.state === "confirmed"
				? { text: DONE, isError: false }
				: result.state === "unknown"
					? { text: "Sent, but whether it arrived is unknown; it will not be resent. Tell the owner.", isError: true }
					: { text: QUEUED, isError: false };
	}
}

/**
 * Ends the bot's turn after a tool that put up a card for the owner: no model request follows, so the bot never words
 * the card again. The run only ends when every call of its round asks to (another call's result is still read).
 */
export const END_TURN = { terminate: true } as const;

/** The gate's verdict as the tool's result; an action waiting for the owner's approval ends the turn. */
export function gateResult(result: GateResult) {
	const message = gateMessage(result);
	return { ...text(message.text, message.isError), ...(result.decision === "ask" ? { control: END_TURN } : {}) };
}

/** A comment on a pull request or issue, posted as the GitHub App (spec section 12); deferred until a bot needs it. */
export function githubCommentTool(gate: Gate) {
	return defineTool({
		name: "comment_on_github",
		description:
			"Comment on a GitHub pull request or issue as the KnightCode Bots app. The owner's approval rules and the routine's grant apply.",
		deferred: true,
		parameters: obj({ repo: str(), number: num(), body: str() }),
		execute: async (args) => {
			const repo = args.repo.toLowerCase();
			const result = await gate({
				tool: "github.comment",
				title: `Comment on ${repo}#${args.number}`,
				target: repo,
				args: { ...args, repo },
			});
			return gateResult(result);
		},
	});
}

export function sendEmailTool(gate: Gate) {
	return defineTool({
		name: "send_email",
		description:
			"Send an email from your own address, never from the owner's mailbox: for mail from the owner's own account use their connected email app. To answer a mail in your inbox, pass its read_email id as inReplyTo so the reply stays in its thread. The owner's approval rules apply.",
		parameters: obj({
			to: str(),
			subject: str(),
			body: str(),
			inReplyTo: opt(str({ description: "The id of the inbox mail this answers" })),
		}),
		execute: async (args) => {
			const result = await gate({
				tool: "email.send",
				title: `Email ${args.to}: ${args.subject}`.slice(0, 200),
				target: args.to,
				args,
			});
			return gateResult(result);
		},
	});
}
