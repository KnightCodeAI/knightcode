// Slack events (spec section 12), through the same Slack app as the channel: a mention, a message containing a
// keyword, an emoji reaction (optionally only the user's own) or any message, in a chosen channel or any the app is in.
// Requests are verified with Slack's signing secret and a five-minute timestamp window.
import type { Trigger } from "@knightcode/bots-protocol";
import { asOutsideText, hmacHex, sameSignature, type TriggerAdapter, type TriggerEvent } from "./triggers.ts";

const WINDOW_SECONDS = 5 * 60;

/** Verifies Slack's v0 signature over the raw body; the body when genuine. */
export async function verifySlack(request: Request, secret: string | undefined, now = Date.now()): Promise<string | undefined> {
	const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
	const signature = request.headers.get("x-slack-signature") ?? "";
	if (!secret || !signature.startsWith("v0=") || !/^\d+$/.test(timestamp)) return undefined;
	if (Math.abs(now / 1000 - Number(timestamp)) > WINDOW_SECONDS) return undefined;
	const body = await request.text();
	return sameSignature(signature.slice(3), await hmacHex(secret, `v0:${timestamp}:${body}`)) ? body : undefined;
}

type SlackBody = {
	type: string;
	challenge?: string;
	team_id?: string;
	authorizations?: { user_id?: string }[];
	event?: {
		type: string;
		text?: string;
		channel?: string;
		user?: string;
		reaction?: string;
		item?: { channel?: string };
		bot_id?: string;
		subtype?: string;
		username?: string;
		bot_profile?: { name?: string };
	};
};

/**
 * An event's run title and text: the channel and person by name once the account's lookup found them ("#deploys",
 * "Raghav"), by id until then.
 */
export function slackDescribe(fields: Record<string, string | undefined>): { title: string; text: string } {
	const where = fields.channelName ? `#${fields.channelName}` : (fields.channel ?? "");
	const who = fields.author ?? fields.userName ?? fields.user ?? "someone";
	const body = fields.text ?? (fields.reaction ? `:${fields.reaction}:` : "");
	return { title: `Slack ${fields.type} in ${where}`, text: asOutsideText("Slack", [`${fields.type} by ${who} in ${where}`, body].join("\n")) };
}

export const slackAdapter: TriggerAdapter<"slack"> = {
	kind: "slack",
	async verify(request, env) {
		const raw = await verifySlack(request, env.SLACK_SIGNING_SECRET);
		if (raw === undefined) return undefined;
		const body = JSON.parse(raw) as SlackBody;
		const event = body.event;
		if (body.type !== "event_callback" || !event || !body.team_id) return [];
		const channel = event.channel ?? event.item?.channel ?? "";
		const kind = event.type === "app_mention" ? "mention" : event.type === "reaction_added" ? "reaction" : event.type === "message" ? "message" : undefined;
		if (!kind) return [];
		// The app's own posts (a bot answering in the channel) never fire a routine: that is how loops start.
		const ownUsers = new Set((body.authorizations ?? []).map((authorization) => authorization.user_id).filter(Boolean));
		if (event.user && ownUsers.has(event.user)) return [];
		// Edits, joins and the like are not messages; a bot's post is (subtype bot_message, or a bot_id).
		if (event.subtype && event.subtype !== "bot_message") return [];
		const fromBot = !!event.bot_id || event.subtype === "bot_message";
		const author = `the bot ${event.bot_profile?.name ?? event.username ?? event.bot_id ?? "unknown"}`;
		const fields = { type: kind, channel, user: event.user, text: event.text, reaction: event.reaction, ...(fromBot ? { fromBot: "1", author } : {}) };
		// Routines index by team; a channel filter is checked in `matches`.
		const result: TriggerEvent = { kind: "slack", routeKey: body.team_id, ...slackDescribe(fields), fields };
		return result;
	},
	matches(trigger: Extract<Trigger, { kind: "slack" }>, event) {
		const { type, channel, channelName, text, reaction, user, owner, fromBot } = event.fields as Record<string, string | undefined>;
		// The owner types "#deploys", "deploys" or the channel's id.
		const wanted = trigger.channel?.trim().replace(/^#/, "").toLowerCase();
		if (wanted && wanted !== channel?.toLowerCase() && wanted !== channelName?.toLowerCase()) return false;
		if (fromBot && (trigger.bots ?? "ignore") === "ignore") return false;
		switch (trigger.match) {
			case "mention":
				return type === "mention";
			case "keyword":
				return type === "message" && !!trigger.keyword && !!text && text.toLowerCase().includes(trigger.keyword.toLowerCase());
			case "reaction":
				if (type !== "reaction" || (trigger.emoji && trigger.emoji.replace(/:/g, "") !== reaction)) return false;
				return !trigger.ownReactionsOnly || (!!owner && owner === user);
			case "any":
				return type === "message" || type === "mention";
		}
	},
};
