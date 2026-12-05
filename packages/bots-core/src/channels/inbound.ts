// Messages arriving from chat apps and mail (spec section 10). A chat is linked once per account; each message goes
// to the bot it is for (router.ts), or to the bot the owner pinned the chat to. Copied from the Worker's worker.ts (the
// /hooks/telegram and /hooks/slack branches, slackChannelPost, receiveEmail); its edges changed from D1 and the
// objects to `Database` and the `ChannelRouting` callbacks.
import type { Database } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { mailOwner } from "../mail/addresses.ts";
import { type FileStore, putFile } from "../files/files.ts";
import { keepMail, mailKept, type MailFile, mayStartBot } from "../mail/inbox.ts";
import {
	type MailAttachment,
	mailAttachments,
	mailHeaders,
	mailConversationBot,
	mailText,
	recordBounce,
	recordCorrespondent,
	recordMailRoute,
} from "../mail/mail.ts";
import type { ChannelLink, ChannelSender, InboundMessage, StoredLink } from "./contract.ts";
import { consumeLinkCode, linkFor, slackInstaller } from "./linking.ts";
import { namedBot, pickBot, routeCandidates, type RouteJudge, routeChat } from "./router.ts";
import { setChannelTitle } from "./settings.ts";

/** What routing needs besides the database. */
export interface ChannelRouting {
	database: Database;
	/** Hands a message to its bot: committed, then the bot woken where this process is (or told). */
	toBot(link: ChannelLink, inbound: InboundMessage, options: { outside: boolean }): Promise<void>;
	/** Tells a Telegram chat something outside a bot's thread (link confirmations, "send your code"). */
	telegramNotice(chatId: string, text: string): Promise<void>;
	/** The Slack sender (for a channel's "Linked" answer). */
	slack: ChannelSender;
	/** A Slack channel's name for Settings; undefined when the app may not read it. */
	slackChannelName(accountId: string, externalChat: string): Promise<string | undefined>;
	/** Fires the bot's email routines a mail matches; how many fired. Without it mail always goes to the thread. */
	mailRoutines?(botId: string, mail: InboundMail): Promise<number>;
	/** Where a mail's attachments are kept, as library files; without it they are only named. */
	files?: FileStore;
	/** The router model's call, for messages naming no bot in a chat not pinned to one; without it they go to the main bot. */
	judge?: RouteJudge;
}

/** What a chat says once it is linked: pinned to one bot, or shared by all the account's bots. */
export function linkedText(linked: StoredLink, room: "chat" | "channel" = "chat"): string {
	if (linked.botId)
		return linked.mode === "mentions"
			? `Linked. Mention me here to reach your bot. To have it follow the whole ${room}, choose Listen in KnightCode Bots, Settings, Chat apps.`
			: "Linked. Your messages here now go to your bot.";
	return linked.mode === "mentions"
		? `Linked. Mention me or name one of your bots here ("Ada, ...") to reach it. To have them follow the whole ${room}, choose Listen in KnightCode Bots, Settings, Chat apps.`
		: 'Linked. Your messages here now reach your bots: name one ("Ada, ...") to reach it, or each message goes to the bot it is for.';
}

/**
 * Whether a message in a group answering only when named is for the account's bots: it mentions the app, or (in a
 * chat shared by all the bots) names one of them.
 */
export async function namedInRoom(database: Database, stored: StoredLink, message: InboundMessage): Promise<boolean> {
	if (stored.mode !== "mentions" || message.mentioned !== false) return true;
	return namesABot(database, stored, message.text);
}

/** Whether `text` names one of the bots sharing a chat; never for a chat pinned to one bot. */
export async function namesABot(database: Database, stored: StoredLink, text: string): Promise<boolean> {
	if (stored.botId) return false;
	const candidates = await database.account(stored.accountId, (sql) => routeCandidates(sql, stored.accountId));
	return namedBot(text, candidates) !== undefined;
}

/** One Telegram update's messages: a link code links the chat; a linked chat's message goes to its bot. */
export async function telegramMessages(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	const { database } = routing;
	for (const message of messages) {
		// A code is tried first, so a chat already linked can move to another bot.
		const linked = await database.system("telegram: link code", (sql) =>
			consumeLinkCode(sql, { channel: "telegram", code: message.text, externalChat: message.externalChat }),
		);
		const stored = linked
			? undefined
			: await database.system("telegram: route", (sql) => linkFor(sql, "telegram", message.externalChat));
		if (stored) {
			// "Mentions only": the rest of the group's talk is not for the bots.
			if (!(await namedInRoom(database, stored, message))) continue;
			const link = await routeChat(database, routing.judge, stored, message.text);
			if (!link) {
				await routing.telegramNotice(message.externalChat, "Make a bot in KnightCode Bots first.");
				continue;
			}
			// Group chats (negative ids) carry other people's words: outside text. The owner is known by their own linked
			// private chat, whose id is their Telegram user id.
			const outside =
				message.externalChat.startsWith("-") &&
				(await database.system("telegram: sender", (sql) => linkFor(sql, "telegram", message.externalUser)))
					?.accountId !== link.accountId;
			await routing.toBot(link, message, { outside });
			continue;
		}
		// An unlinked group's talk is not for the bot: only being named there gets the "send your code" answer.
		if (!linked && message.mentioned === false) continue;
		// A chat app linked: the getting-started step is done. A group is known by its name.
		if (linked)
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (message.title)
					await setChannelTitle(sql, linked.accountId, `telegram:${message.externalChat}`, message.title);
			});
		await routing.telegramNotice(
			message.externalChat,
			!linked
				? "Send the link code shown in KnightCode Bots, Settings, Chat apps."
				: linked.botId && linked.mode === "mentions"
					? "Linked. Mention me or reply to me here to reach your bot. To have it follow the whole chat, choose Listen in KnightCode Bots, Settings, Chat apps."
					: linkedText(linked),
		);
	}
}

/** The owner's DMs with the Slack app ("Link DMs") go to the bot each is for, or the bot they pinned them to. */
export async function slackDirect(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	for (const message of messages) {
		const stored = await routing.database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
		const link = stored && (await routeChat(routing.database, routing.judge, stored, message.text));
		if (link) await routing.toBot(link, message, { outside: false });
	}
}

/**
 * A post in a Slack channel. Mentioning the app with a link code from Settings links the channel (Mentions only to
 * start); in a linked channel, Mentions only passes what names the app (or one of the bots), Listen passes everything. Only the owner who
 * installed the app speaks as the owner; other bots' posts reach the bot only when they name it, so two bots
 * listening in one channel cannot keep answering each other.
 */
export async function slackChannelPost(routing: ChannelRouting, message: InboundMessage): Promise<void> {
	const { database } = routing;
	const [team] = message.externalChat.split(":");
	if (message.mentioned) {
		const code = message.text.replace(/<@[A-Z0-9]+>/g, "").trim();
		const linked = await database.system("slack: link code", async (sql) => {
			const link = await consumeLinkCode(sql, {
				channel: "slack",
				code,
				externalChat: message.externalChat,
				group: true,
			});
			// A code from an account that did not install the app in this workspace links nothing.
			if (link && !(await slackInstaller(sql, team!, link.accountId))) {
				await sql.query("DELETE FROM channel_links WHERE channel = 'slack' AND external_chat = $1", [
					message.externalChat,
				]);
				return null;
			}
			return link;
		});
		if (linked === null) return;
		if (linked) {
			const name = await routing.slackChannelName(linked.accountId, message.externalChat);
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (name) await setChannelTitle(sql, linked.accountId, `slack:${message.externalChat}`, name);
			});
			// The notice speaks for the app, not for a bot.
			await routing.slack.send({ ...linked, botId: linked.botId ?? "" }, { text: linkedText(linked, "channel") });
			return;
		}
	}
	const stored = await database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
	if (!stored) return;
	const mentioned = message.mentioned === true || (await namesABot(database, stored, message.text));
	if (stored.mode === "mentions" && !mentioned) return;
	if (message.externalUser.startsWith("bot:") && !mentioned) return;
	const link = await routeChat(database, routing.judge, stored, message.text);
	if (!link) return;
	const owner = (await database.system("slack: installer", (sql) => slackInstaller(sql, team!, link.accountId)))
		?.ownerUserId;
	await routing.toBot(link, message, { outside: !owner || message.externalUser !== owner });
}

/** One mail as the forwarding Worker delivers it: the envelope and the raw message. */
export interface InboundMail {
	from: string;
	to: string;
	raw: string;
}

/** `Name <a@b>` or `a@b` as `a@b`, lower-case. */
const addressOf = (value: string) => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

/**
 * Mail to the account's address (or a bot's own older address, or the account's tagged with a bot). Mail to the
 * account's address goes to the bot whose mail it answers, else the last bot to write with the sender lately, else
 * (from someone the account already knows) the bot the router picks, else the main bot's inbox: a stranger's mail
 * never spends the owner's money on routing. Bounce reports count against the account's sending health. The sender becomes a
 * correspondent (replies to them are not capped). Every mail is kept in the bot's inbox. Matching email routines fire;
 * otherwise mail from the owner or from someone the account's bots wrote to goes to the bot's thread as outside text,
 * and the bot's answer is a reply. Anyone else's mail only waits in the inbox, so a stranger cannot start (and spend)
 * a run. Whether it reached a bot.
 */
export async function receiveMail(
	routing: Pick<ChannelRouting, "database" | "toBot" | "mailRoutines" | "files" | "judge">,
	mail: InboundMail,
): Promise<boolean> {
	const { database } = routing;
	const owner = await database.system("mail: route", (sql) => mailOwner(sql, addressOf(mail.to)));
	if (!owner) return false;
	const { accountId } = owner;
	const from = addressOf(mail.from);
	const headers = mailHeaders(mail.raw);
	if (/^(mailer-daemon|postmaster)@/i.test(from) || /multipart\/report/i.test(headers.get("content-type") ?? "")) {
		await database.account(accountId, (sql) => recordBounce(sql, accountId));
		return true;
	}
	const messageId = headers.get("message-id");
	const references = (headers.get("references") ?? "").split(/\s+/).filter(Boolean);
	const inReplyTo = (headers.get("in-reply-to") ?? "").split(/\s+/).filter(Boolean);
	// A redelivered mail is the same mail: kept once, and it starts nothing twice. Mail to the account's address
	// was routed once already: it goes to the same bot.
	const routedBefore =
		!owner.botId && messageId
			? await database.account(
					accountId,
					async (sql) =>
						(await sql.query<{ bot_id: string }>("SELECT bot_id FROM mail_routes WHERE message_id = $1", [messageId]))
							.rows[0]?.bot_id,
				)
			: undefined;
	const earlier = owner.botId ?? routedBefore;
	if (messageId && earlier && (await database.account(accountId, (sql) => mailKept(sql, earlier, messageId))))
		return true;
	// As the Worker's email handler: at most 2 MB of mail read, 200,000 characters of it kept.
	const attachments = mailAttachments(mail.raw);
	// Small text files are part of what the mail says, as a text file the owner attaches in the chat is.
	const text = (mailText(mail.raw.slice(0, 2_000_000)) + inlineTexts(attachments)).slice(0, 200_000);
	const subject = headers.get("subject") ?? "";
	// Asked before the sender becomes a correspondent: writing first is not being written to.
	const known = await database.account(accountId, async (sql) => {
		const known = await mayStartBot(sql, accountId, from);
		await recordCorrespondent(sql, accountId, from);
		return known;
	});
	const botId =
		earlier ??
		(await database.account(accountId, (sql) =>
			mailConversationBot(sql, accountId, from, [...inReplyTo, ...references]),
		)) ??
		(
			await pickBot(database, routing.judge, {
				accountId,
				text: subject
					? `Subject: ${subject}
${text}`
					: text,
				ask: known,
			})
		)?.botId;
	if (!botId) return false;
	const bot = { accountId, botId };
	const routed = !owner.botId;
	if (routed && messageId)
		await database.account(accountId, (sql) =>
			recordMailRoute(sql, { messageId, accountId, botId, correspondent: from }),
		);
	// A matching email routine takes the mail; otherwise a known sender's goes to the bot's thread.
	const byRoutine = routing.mailRoutines ? (await routing.mailRoutines(bot.botId, mail)) > 0 : false;
	const started = byRoutine || known;
	const files = await keepAttachments(routing.files, bot, attachments, started);
	await database.account(bot.accountId, (sql) =>
		keepMail(sql, bot.accountId, bot.botId, {
			from,
			subject,
			text,
			...(messageId ? { messageId } : {}),
			references,
			files,
			started,
		}),
	);
	if (!started || byRoutine) return true;
	await routing.toBot(
		{
			channel: "email",
			externalChat: from,
			accountId: bot.accountId,
			botId: bot.botId,
			mode: "direct",
			...(routed ? { routed: true } : {}),
		},
		{
			channel: "email",
			externalChat: from,
			externalUser: from,
			text: withFileList(text, files),
			...(messageId ? { messageId } : {}),
			references,
			subject,
		},
		// Mail is always outside text: an envelope sender, even the owner's address, proves nothing about who wrote it.
		{ outside: true },
	);
	return true;
}

/** A mail keeps at most this many files, each at most this large (what an app tool can take). */
const MAIL_FILES_MAX = 10;
const MAIL_FILE_MAX = 15 * 1024 * 1024;

/**
 * A mail's attachments as the inbox records them. Files cost the owner storage, so only mail that starts the bot (the
 * owner's, a known correspondent's, a routine's) has them kept, as library files of the bot; anyone else's are named.
 */
async function keepAttachments(
	store: FileStore | undefined,
	bot: { accountId: string; botId: string },
	attachments: MailAttachment[],
	started: boolean,
): Promise<MailFile[]> {
	const files: MailFile[] = [];
	for (const [index, attachment] of attachments.entries()) {
		const named = { name: attachment.name, mime: attachment.mime, size: attachment.bytes.byteLength };
		const notKept = !started
			? "only mail that starts the bot keeps its files"
			: !store
				? "files are not kept here"
				: index >= MAIL_FILES_MAX
					? `a mail keeps at most ${MAIL_FILES_MAX} files`
					: named.size === 0 || named.size > MAIL_FILE_MAX
						? "files go up to 15 MB"
						: undefined;
		if (notKept || !store) {
			files.push({ ...named, notKept: notKept ?? "files are not kept here" });
			continue;
		}
		const ref = await putFile(
			store,
			bot.accountId,
			{ name: attachment.name, kind: "attachment", botId: bot.botId, mime: attachment.mime },
			attachment.bytes,
		);
		files.push({ ...named, file: ref.id });
	}
	return files;
}

/** The mail's text with its kept files listed by library id, so the bot can hand them to its tools. */
const withFileList = (text: string, files: MailFile[]) => {
	const kept = files.filter((file) => file.file);
	return kept.length
		? `${text}\n\nAttached files (library ids): ${kept.map((file) => `${file.name} (${file.file})`).join(", ")}`
		: text;
};

/** A text file attached to a mail is read inline up to this size; larger ones and other files are only kept or named. */
const INLINE_TEXT_MAX = 100_000;

/** The mail's small text files, each under its name, to follow the mail's own words. */
const inlineTexts = (attachments: MailAttachment[]) =>
	attachments
		.filter(
			(file) =>
				/^text\/|json|csv|xml|yaml|markdown/.test(file.mime) &&
				file.bytes.byteLength > 0 &&
				file.bytes.byteLength <= INLINE_TEXT_MAX,
		)
		.map((file) => `\n\n--- Attached file ${file.name} ---\n${new TextDecoder().decode(file.bytes).trim()}`)
		.join("");
