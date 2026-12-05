// Which of an account's bots a message in one of its shared chats is for (spec section 10). A chat app or the
// account's mail address is linked once per account, not once per bot, so each message is routed: a chat the owner
// pinned goes to its bot; a message that names a bot ("@Ada", "Ada, ...") goes to it; anything else is read by the
// router model against what each bot is for, the apps it can use, and who the owner was talking to. The router never
// decides by guessing: an answer that does not parse, names no bot of the account, is unsure, fails or takes too long
// stays with the bot of a conversation still going on, else lands on the account's main bot, and says why in the
// log. The model call is injected, so the decision is a plain function the tests drive without a network.
import type { ModelRef } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { AccountState } from "../account/state.ts";
import { accountBotIds, botModel } from "../bots/bots.ts";
import { SettingsStore } from "../bots/settings.ts";
import type { ChannelLink, StoredLink } from "./contract.ts";
import { noteRouted } from "./linking.ts";

/** A message this soon after the chat's last one carries on its conversation, unless the router places it elsewhere. */
export const FOLLOW_UP_MS = 2 * 60_000;
/** Below this the router's pick is a guess, and a guess goes to the main bot instead. */
export const ROUTER_MIN_CONFIDENCE = 0.6;
/** The router's answer is not waited on longer than this. */
export const ROUTER_TIMEOUT_MS = 8_000;
/** At most this much of a message is shown to the router. */
const ROUTER_TEXT_MAX = 2_000;

/** One call to the router model: system and user text in, its text out. May throw; the router absorbs it. */
export type RouteJudge = (accountId: string, model: ModelRef, system: string, user: string) => Promise<string>;

/** A bot a message may be for. */
export interface RouteCandidate {
	id: string;
	name: string;
	purpose?: string;
	/** The apps it can use, by id: a hint for the router, never a filter. */
	apps: string[];
	paused: boolean;
	main: boolean;
	manager: boolean;
}

/** How a message found its bot. */
export type RouteHow = "pinned" | "named" | "follow-up" | "router" | "only" | "main";

export interface RoutePick {
	botId: string;
	how: RouteHow;
	/** For `main`: why the router did not decide (unreachable, unparsed, off-roster, unsure). */
	undecided?: string;
}

/** The account's bots a message may be for: every bot not archived, in sidebar order. */
export async function routeCandidates(sql: Sql, accountId: string): Promise<RouteCandidate[]> {
	const sidebar = await new AccountState(sql, accountId).sidebar();
	const out: RouteCandidate[] = [];
	for (const id of await accountBotIds(sql)) {
		const flags = sidebar.bots[id] ?? {};
		if (flags.archived) continue;
		const settings = await new SettingsStore(sql, accountId, id).read();
		out.push({
			id,
			name: settings.name,
			...(settings.purpose ? { purpose: settings.purpose } : {}),
			apps: settings.appIds ?? [],
			paused: flags.paused ?? false,
			main: flags.main ?? false,
			manager: settings.manager ?? false,
		});
	}
	return out;
}

/** The bot a message goes to when nothing else decides: the main bot, else a Chief of Staff, else the first awake. */
export function mainBot(candidates: readonly RouteCandidate[]): RouteCandidate | undefined {
	const awake = candidates.filter((bot) => !bot.paused);
	return (
		awake.find((bot) => bot.main) ??
		awake.find((bot) => bot.manager) ??
		awake[0] ??
		candidates.find((bot) => bot.main) ??
		candidates[0]
	);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The bot a message names: "@Ada" anywhere, or "Ada," / "Ada:" / "Hey Ada," at its start. Undefined unless exactly
 * one bot is named; a name inside a longer named one ("Al" in "Alex") gives way to it.
 */
export function namedBot(text: string, candidates: readonly RouteCandidate[]): RouteCandidate | undefined {
	const named = candidates.filter((bot) => {
		const name = escape(bot.name.trim());
		if (!name) return false;
		const mention = new RegExp(`@${name}(?![\\p{L}\\p{N}])`, "iu");
		const opening = new RegExp(`^\\s*(?:(?:hey|hi|hello|ok|okay)[\\s,]+)?${name}\\s*(?:[,:!]|$)`, "iu");
		return mention.test(text) || opening.test(text);
	});
	const longest = named.filter(
		(bot) =>
			!named.some(
				(other) =>
					other !== bot &&
					other.name.length > bot.name.length &&
					other.name.toLowerCase().includes(bot.name.toLowerCase()),
			),
	);
	return longest.length === 1 ? longest[0] : undefined;
}

/** What the router reads: the bots, who the chat was talking to, and the message. */
export function routerPrompt(
	candidates: readonly RouteCandidate[],
	text: string,
	talkingWith?: { name: string; minutesAgo: number },
): { system: string; user: string } {
	const roster = candidates
		.map((bot) =>
			[
				`- id: ${bot.id}`,
				`  name: ${bot.name}`,
				`  for: ${bot.purpose || "(no purpose given)"}`,
				...(bot.apps.length ? [`  can use: ${bot.apps.join(", ")}`] : []),
			].join("\n"),
		)
		.join("\n");
	const system = [
		"You route the owner's message to the one bot it is for. The owner reaches all their bots through one chat, and you decide which bot answers.",
		"The bots:",
		roster,
		"",
		"Pick the bot whose purpose fits the message. When the message plainly carries on the conversation the owner was having, keep the bot they were talking to.",
		...(candidates.some((bot) => bot.apps.length > 0)
			? [
					"When the message names an app only some bots can use, prefer one of them: a bot without the app cannot reach it. Purpose still comes first.",
				]
			: []),
		'Reply with only JSON: {"bot": "<one id from the list>", "confidence": <0 to 1>}. When no bot clearly fits, give your best guess a low confidence.',
	].join("\n");
	const clipped = text.length > ROUTER_TEXT_MAX ? `${text.slice(0, ROUTER_TEXT_MAX)}…` : text;
	const user = [
		...(talkingWith
			? [
					`The owner was last talking with ${talkingWith.name}, ${talkingWith.minutesAgo < 1 ? "just now" : `${talkingWith.minutesAgo} minutes ago`}.`,
					"",
				]
			: []),
		"The owner's new message:",
		clipped,
	].join("\n");
	return { system, user };
}

/** The bot the router's answer names with enough confidence, or why it does not. */
export function routerAnswer(
	answer: string,
	candidates: readonly RouteCandidate[],
): { bot: RouteCandidate } | { undecided: "unparsed" | "off-roster" | "unsure" } {
	const json = /\{[\s\S]*\}/.exec(answer);
	if (!json) return { undecided: "unparsed" };
	let parsed: { bot?: unknown; confidence?: unknown };
	try {
		parsed = JSON.parse(json[0]) as typeof parsed;
	} catch {
		return { undecided: "unparsed" };
	}
	const said = typeof parsed.bot === "string" ? parsed.bot.trim() : "";
	// No pick at all is the router saying it is not sure.
	if (!said) return { undecided: "unsure" };
	// The id, or the bot's name when the model gave that instead; anything else is never acted on.
	const bot =
		candidates.find((one) => one.id === said) ??
		candidates.find((one) => one.name.toLowerCase() === said.toLowerCase());
	if (!bot) return { undecided: "off-roster" };
	const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
	return confidence >= ROUTER_MIN_CONFIDENCE ? { bot } : { undecided: "unsure" };
}

/** The model the router runs on: the owner's Routing helper, else the main bot's own model. */
async function routerModel(sql: Sql, accountId: string, main: RouteCandidate): Promise<ModelRef | undefined> {
	const chosen = (await new AccountState(sql, accountId).profile()).helperModels.router;
	return chosen ?? (await botModel(sql, main.id));
}

/**
 * The bot a message in a chat of `accountId` is for. `last` is the bot the chat was talking to and when; `ask`
 * false skips the router (mail from a stranger must not spend the owner's money), landing on the main bot.
 */
export async function pickBot(
	database: Database,
	judge: RouteJudge | undefined,
	input: {
		accountId: string;
		text: string;
		pinned?: string;
		last?: { botId: string; at: number };
		ask?: boolean;
	},
	now = Date.now(),
): Promise<RoutePick | undefined> {
	if (input.pinned) return { botId: input.pinned, how: "pinned" };
	const { candidates, model } = await database.account(input.accountId, async (sql) => {
		const candidates = await routeCandidates(sql, input.accountId);
		const main = mainBot(candidates);
		return { candidates, model: main && judge ? await routerModel(sql, input.accountId, main) : undefined };
	});
	const main = mainBot(candidates);
	if (!main) return undefined;
	// Naming a bot always wins, even a paused one: it answers that it is paused.
	const named = namedBot(input.text, candidates);
	if (named) return { botId: named.id, how: "named" };
	const lastBot = input.last && candidates.find((bot) => bot.id === input.last!.botId);
	// A conversation going on: what the router is not sure of stays with the bot the owner is talking to. A change of
	// subject still goes where it belongs (found live: "plan my week" right after a code question stayed with the
	// reviewer).
	const recent = lastBot && input.last && now - input.last.at < FOLLOW_UP_MS ? lastBot : undefined;
	const unsure = (undecided: string): RoutePick =>
		recent ? { botId: recent.id, how: "follow-up", undecided } : { botId: main.id, how: "main", undecided };
	const awake = candidates.filter((bot) => !bot.paused);
	if (awake.length <= 1) return { botId: (awake[0] ?? main).id, how: "only" };
	if (input.ask === false || !judge || !model) return unsure("not asked");
	const { system, user } = routerPrompt(
		awake,
		input.text,
		lastBot && input.last ? { name: lastBot.name, minutesAgo: Math.floor((now - input.last.at) / 60_000) } : undefined,
	);
	let answer: string;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		answer = await Promise.race([
			judge(input.accountId, model, system, user),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out")), ROUTER_TIMEOUT_MS);
			}),
		]);
	} catch (error) {
		console.warn("router: unreachable:", error instanceof Error ? error.message : error);
		return unsure("unreachable");
	} finally {
		clearTimeout(timer);
	}
	const decided = routerAnswer(answer, awake);
	if ("bot" in decided) return { botId: decided.bot.id, how: "router" };
	console.warn(`router: ${decided.undecided}`);
	return unsure(decided.undecided);
}

/**
 * A linked chat's message as a link to the bot it is for: the pinned bot, or the routed one (remembered as the bot
 * the chat is talking to). Undefined when the account has no bot.
 */
export async function routeChat(
	database: Database,
	judge: RouteJudge | undefined,
	stored: StoredLink,
	text: string,
	now = Date.now(),
): Promise<ChannelLink | undefined> {
	const pick = await pickBot(
		database,
		judge,
		{
			accountId: stored.accountId,
			text,
			...(stored.botId ? { pinned: stored.botId } : {}),
			...(stored.lastBotId && stored.lastRoutedAt
				? { last: { botId: stored.lastBotId, at: stored.lastRoutedAt } }
				: {}),
		},
		now,
	);
	if (!pick) return undefined;
	const link: ChannelLink = {
		channel: stored.channel,
		externalChat: stored.externalChat,
		accountId: stored.accountId,
		botId: pick.botId,
		mode: stored.mode,
	};
	// Pinned, or the only bot that can answer: nothing to remember, and no name to put on its replies.
	if (pick.how === "pinned" || pick.how === "only") return link;
	await database.system("chat: routed", (sql) => noteRouted(sql, stored.channel, stored.externalChat, pick.botId, now));
	return { ...link, routed: true };
}
