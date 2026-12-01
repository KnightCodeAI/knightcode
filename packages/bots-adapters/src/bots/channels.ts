// A bot's chats on Node (spec section 10): a message from a linked chat or mail goes to the bot's run (committed,
// then woken where this process is, as the owner's own messages are), and the run's answer goes back to the chat it
// came from once the run ends, on whichever process held the bot. A chat that cannot show a card is told where to
// answer it. Copied from the Worker's BotObject (channelMessage, #deliverReplies, #waitForOwner's chat half,
// #replyAfterCard, emailWriteAdapter); its edges changed from the object to `channel_replies` and the runner hooks.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import { apiTaskStarted } from "@knightcode/bots-core/api";
import { markOutside } from "@knightcode/bots-core/approvals";
import {
	approvalReply,
	type ChannelCommand,
	channelCommand,
	type ChannelLink,
	type ChannelSenders,
	COMMANDS_HELP,
	memoryText,
	PRIVATE_COMMANDS,
	PRIVATE_IN_ROOM,
	statusText,
	usageText,
	channelInputText,
	channelRequestId,
	channelRules,
	type InboundMessage,
	pendingReplies,
	recordChannelReply,
	replyAdmitted,
	replyAfterCard,
	replyDone,
	waitAfterCard,
	waitingChats,
	waitingNotice,
} from "@knightcode/bots-core/channels";
import { isQuiet } from "@knightcode/bots-core/threads";
import { capName, capResets, reachedCap } from "@knightcode/bots-core/billing";
import { noteCap } from "./caps.ts";
import { isPaused, meta, pausedText, SettingsStore } from "@knightcode/bots-core/bots";
import { botWaitingCount } from "@knightcode/bots-core/inbox";
import { NotesStore, OpenWork } from "@knightcode/bots-core/memory";
import { usageRows } from "@knightcode/bots-core/billing";
import { mailThread } from "@knightcode/bots-core/mail";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, wakeBot, wakeRun } from "../runs/wake.ts";
import { replyWithCharts } from "../channels/charts.ts";
import { ownerSpoke, RUN_KEY } from "./actions.ts";
import { setPaused } from "./pause.ts";

const context = BACKGROUND_CONTEXT;

/** What a bot's chats need: every channel's sender and the site's origin (for "answer in KnightCode Bots"). */
export interface BotChannelsConfig {
	senders: ChannelSenders;
	appOrigin: string;
	/**
	 * Answers the bot's one waiting approval from the owner's direct chat ("yes" or "no"), as the app's buttons do; what
	 * the chat is told, or undefined when no approval waits (the message then goes to the bot).
	 */
	approvals?: (link: ChannelLink, decision: "allow" | "deny") => Promise<string | undefined>;
	/** The domain bots' addresses are on (a renamed bot claims its new name's address). */
	mailDomain?: string;
}

/** Hands a chat's message to its bot: the chat waits for the answer, the message is committed and the bot woken. */
export async function channelToBot(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	link: ChannelLink,
	inbound: InboundMessage,
	options: { outside: boolean },
	/** Where the bot's chats are answered at once (/status, /stop, /help); without it every message goes to the bot. */
	commands?: Pick<BotChannelsConfig, "senders" | "appOrigin" | "approvals">,
): Promise<void> {
	const { accountId, botId } = link;
	// The owner's own command, from a chat app (never mail, never someone else in a room), is answered without the model.
	const command =
		commands && !options.outside && inbound.channel !== "email" ? channelCommand(inbound.text) : undefined;
	if (command) {
		const text = await answerCommand(pool, database, runner, commands!.appOrigin, link, command);
		await commands!.senders[link.channel]
			.send(link, { text })
			.catch((error: unknown) => console.error(`bot ${botId}: command`, error));
		return;
	}
	// "Yes" or "no" from the owner's own direct chat answers the approval waiting there; never in a room, never mail.
	const decision =
		commands?.approvals &&
		!options.outside &&
		link.mode === "direct" &&
		inbound.channel !== "email" &&
		inbound.channel !== "api"
			? approvalReply(inbound.text)
			: undefined;
	if (decision) {
		const said = await commands!.approvals!(link, decision);
		if (said !== undefined) {
			await commands!.senders[link.channel]
				.send(link, { text: said })
				.catch((error: unknown) => console.error(`bot ${botId}: approval reply`, error));
			return;
		}
	}
	const paused = await database.account(accountId, async (sql) =>
		(await isPaused(sql, accountId, botId)) ? (await new SettingsStore(sql, accountId, botId).read()).name : undefined,
	);
	if (paused !== undefined) {
		// Said in a direct chat; a room the bot listens in is not told each time.
		if (commands && link.mode === "direct" && inbound.channel !== "email")
			await commands.senders[link.channel]
				.send(link, { text: pausedText(paused), purpose: "refused" })
				.catch((error: unknown) => console.error(`bot ${botId}: paused reply`, error));
		return;
	}
	// A reached usage cap holds messages from other people, and the owner's own too when they chose so.
	const capped = await database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, botId, !options.outside);
		if (!cap) return undefined;
		const first = await noteCap(
			sql,
			accountId,
			botId,
			cap,
			`A message in ${CHANNEL_NAMES[inbound.channel] ?? inbound.channel} was not answered.`,
		);
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		return {
			first,
			text: `${name} can't answer now: ${capName(cap, name)} is reached. It answers again ${capResets(cap)}.`,
		};
	});
	if (capped) {
		// The owner hears it in their direct chat every time; a room hears it once per cap and period.
		if (commands && inbound.channel !== "email" && (link.mode === "direct" ? !options.outside : capped.first))
			await commands.senders[link.channel]
				.send(link, { text: capped.text, purpose: "refused" })
				.catch((error: unknown) => console.error(`bot ${botId}: cap reply`, error));
		// The note shows in the bot's chat even while it is open nowhere.
		if (capped.first) await wakeBot(pool, runner, accountId, botId);
		return;
	}
	const requestId = channelRequestId(inbound);
	const rules = await database.account(accountId, async (sql) => {
		if (options.outside)
			await markOutside(sql, accountId, botId, RUN_KEY, inbound.channel === "email" ? "email" : "channel");
		await recordChannelReply(sql, accountId, requestId, link, inbound);
		return link.mode === "direct" ? undefined : channelRules(sql, accountId, `${link.channel}:${link.externalChat}`);
	});
	if (!options.outside) await ownerSpoke(database, accountId, botId, inbound.text);
	await wakeRun(pool, runner, accountId, botId, {
		requestId,
		content: channelInputText(link, inbound, options.outside, rules),
	});
}

/** Each chat app as a sentence names it. */
const CHANNEL_NAMES: Record<string, string> = {
	telegram: "Telegram",
	slack: "Slack",
	email: "email",
	api: "work sent through the API",
};

/** Carries out an owner's chat-app command and says what happened. */
async function answerCommand(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	appOrigin: string,
	link: ChannelLink,
	command: ChannelCommand,
): Promise<string> {
	const { accountId, botId } = link;
	if (command === "help") return COMMANDS_HELP;
	if (PRIVATE_COMMANDS.includes(command) && link.mode !== "direct") return PRIVATE_IN_ROOM;
	const page = `${appOrigin}/bots/${encodeURIComponent(botId)}`;
	if (command === "usage") {
		const start = new Date();
		const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
		return database.account(accountId, async (sql) => {
			const rows = (await usageRows(sql, monthStart)).filter((row) => row.botId === botId);
			return usageText({
				name: (await new SettingsStore(sql, accountId, botId).read()).name,
				month: new Date(monthStart).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
				runs: rows.reduce((sum, row) => sum + row.runs, 0),
				inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
				outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
				costUsd: rows.reduce((sum, row) => sum + row.costUsd, 0),
				where: `${appOrigin}/usage`,
			});
		});
	}
	if (command === "memory")
		return database.account(accountId, async (sql) => {
			const store = new NotesStore(sql, accountId, botId);
			const active = await store.active();
			return memoryText({
				name: (await new SettingsStore(sql, accountId, botId).read()).name,
				notes: active.filter((note) => !note.pending),
				waiting: (await store.list()).filter((note) => note.pending && !note.letGo).length,
				where: `${page}/memory`,
			});
		});
	const state = await database.account(accountId, async (sql) => ({
		name: (await new SettingsStore(sql, accountId, botId).read()).name,
		paused: await isPaused(sql, accountId, botId),
		working: (await meta(sql, botId, "status")) === "working",
		waiting: await botWaitingCount(sql, botId),
		openWork: (await new OpenWork(sql, accountId, botId).list()).filter((item) => !item.done).map((item) => item.text),
	}));
	if (command === "stop") {
		if (!state.working) return `${state.name} is not working on anything.`;
		await wakeRun(pool, runner, accountId, botId, { kind: "stop", requestId: crypto.randomUUID() });
		return `Stopped ${state.name}.`;
	}
	if (command === "pause") {
		if (state.paused) return `${state.name} is already paused. Send /resume to give it work again.`;
		await setPaused(pool, database, runner, accountId, botId, true);
		return `Paused ${state.name}: its work stopped and nothing new starts. Send /resume to give it work again.`;
	}
	if (command === "resume") {
		if (!state.paused) return `${state.name} is not paused.`;
		await setPaused(pool, database, runner, accountId, botId, false);
		return `Resumed ${state.name}.`;
	}
	return statusText({ ...state, where: `${appOrigin}/bots/${encodeURIComponent(botId)}` });
}

/**
 * The runner's hook for each admitted input: a chat's message is now a submission whose answer it waits for, and a
 * note after a card (`afterCard`) starts the run whose answer the chats stopped by that card hear.
 */
export async function channelInputAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (input.kind && input.kind !== "input") return;
	await database.account(bot.accountId, async (sql) => {
		await replyAdmitted(sql, bot.botId, input.requestId, submissionId);
		// Work sent through the API is now being worked on.
		const task = /^channel:api:([^:]+):/.exec(input.requestId)?.[1];
		if (task) await apiTaskStarted(sql, task);
		if (input.afterCard) await replyAfterCard(sql, bot.accountId, bot.botId, submissionId);
	});
}

/** Sends answered chat messages' answers back where they came from, each once. Called when the bot's work ends. */
export async function deliverReplies(database: Database, config: BotChannelsConfig, bot: RunningBot): Promise<void> {
	const { accountId, botId, harness } = bot;
	const pending = await database.account(accountId, (sql) => pendingReplies(sql, botId));
	if (pending.length === 0) return;
	const root = await harness.root(context);
	let again = false;
	for (const row of pending) {
		const submission = await harness.submission(row.submissionId as never, context);
		const record = submission ? await submission.status(context) : undefined;
		if (record && record.status !== "done" && record.status !== "unanswered") continue;
		const answer =
			record?.status === "done" && record.type === "input"
				? (await root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context)).items[0]
				: undefined;
		const message = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
		const text = (message?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		// A run that ended without words stopped for the owner (a card): the chat hears the answer of the run their
		// answer starts.
		if (answer && !text) {
			// The owner's answer may already have started (and ended) that run: then its answer is delivered now.
			if (
				(await database.account(accountId, (sql) => waitAfterCard(sql, botId, row.requestId, row.submissionId))) ===
				"moved"
			)
				again = true;
			continue;
		}
		await database.account(accountId, (sql) => replyDone(sql, botId, row.requestId));
		// PASS is the bot choosing to stay quiet (a room it only listens in): nothing is sent. Work sent through the API
		// still hears that the run ended, without words.
		if (!answer || !text || isQuiet(text)) {
			if (row.link.channel === "api")
				await config.senders.api
					.send(row.link, { text: "", purpose: "reply" })
					.catch((error: unknown) => console.error(`bot ${botId}: api reply`, error));
			continue;
		}
		// These apps cannot draw a chart block: each becomes a picture (or its data as text).
		// Work sent through the API keeps the answer as written, chart blocks and all.
		const reply =
			row.link.channel === "api" ? { text, images: [] } : await replyWithCharts(text, row.link.channel === "email");
		const sent = await config.senders[row.link.channel]
			.send(row.link, {
				text: reply.text,
				...(reply.images.length ? { images: reply.images } : {}),
				...(row.replyTo ? { replyTo: row.replyTo } : {}),
				...(row.references ? { references: row.references } : {}),
				...(row.subject ? { subject: row.subject } : {}),
				purpose: "reply",
			})
			.catch((error: unknown) => ({ ok: false as const, error: String(error), retryable: false }));
		if (!sent.ok) console.error(`bot ${botId}: the ${row.link.channel} reply was not sent: ${sent.error}`);
	}
	if (again) await deliverReplies(database, config, bot);
}

/** A card now waits for the owner: a chat app waiting on this bot, which cannot show the card, is told where to answer. */
export async function tellWaitingChats(
	database: Database,
	config: BotChannelsConfig,
	accountId: string,
	botId: string,
	title: string,
	typed: boolean | "approval" = false,
): Promise<void> {
	const where = `${config.appOrigin}/bots/${encodeURIComponent(botId)}`;
	for (const link of await database.account(accountId, (sql) => waitingChats(sql, botId)))
		await config.senders[link.channel]
			.send(link, { text: waitingNotice(link, title, where, typed), purpose: "waiting" })
			.catch((error: unknown) => console.error(`bot ${botId}: waiting notice`, error));
}

/** A progress line to the chat apps (never email, where every send is a whole message) waiting on this bot's answer. */
export async function sendProgress(
	database: Database,
	config: BotChannelsConfig,
	accountId: string,
	botId: string,
	line: string,
): Promise<void> {
	for (const link of await database.account(accountId, (sql) => waitingChats(sql, botId)))
		await config.senders[link.channel]
			.send(link, { text: line, purpose: "progress" })
			.catch((error: unknown) => console.error(`bot ${botId}: progress`, error));
}

/**
 * send_email's delivery: a "neither" adapter (a sent mail cannot be checked or deduplicated, so it is never resent). A
 * reply to an inbox mail carries its In-Reply-To and References, so it lands in that thread.
 */
export function emailWriteAdapter(
	senders: ChannelSenders,
	database: Database,
	accountId: string,
	botId: string,
): WriteAdapter {
	return {
		id: "email.send",
		kind: "neither",
		send: async (action) => {
			const args = action.intent.args as { to: string; subject: string; body: string; inReplyTo?: string };
			const thread = args.inReplyTo
				? await database.account(accountId, (sql) => mailThread(sql, botId, args.inReplyTo!))
				: undefined;
			if (args.inReplyTo && !thread)
				return { ok: false, error: `There is no mail ${args.inReplyTo} in the inbox to reply to.`, retryable: false };
			const link: ChannelLink = { channel: "email", externalChat: args.to, accountId, botId, mode: "direct" };
			const result = await senders.email.send(link, {
				text: args.body,
				subject: args.subject,
				...(thread?.messageId ? { replyTo: thread.messageId, references: thread.references } : {}),
			});
			return result.ok
				? { ok: true }
				: { ok: false, error: result.error, ...(result.retryable === false ? { retryable: false } : {}) };
		},
	};
}
