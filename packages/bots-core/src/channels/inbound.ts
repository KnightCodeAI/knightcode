// Messages arriving from chat apps and mail, routed to the bot their chat is linked to (spec section 10). Copied from
// the Worker's worker.ts (the /hooks/telegram and /hooks/slack branches, slackChannelPost, receiveEmail); its edges
// changed from D1 and the objects to `Database` and the `ChannelRouting` callbacks.
import type { Database } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { addressOwner } from "../mail/addresses.ts";
import { type FileStore, putFile } from "../files/files.ts";
import { keepMail, mailKept, type MailFile, mayStartBot } from "../mail/inbox.ts";
import {
	type MailAttachment,
	mailAttachments,
	mailHeaders,
	mailText,
	recordBounce,
	recordCorrespondent,
} from "../mail/mail.ts";
import type { ChannelLink, ChannelSender, InboundMessage } from "./contract.ts";
import { consumeLinkCode, linkFor, slackInstaller } from "./linking.ts";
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
}

/** One Telegram update's messages: a link code links the chat; a linked chat's message goes to its bot. */
export async function telegramMessages(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	const { database } = routing;
	for (const message of messages) {
		// A code is tried first, so a chat already linked can move to another bot.
		const linked = await database.system("telegram: link code", (sql) =>
			consumeLinkCode(sql, { channel: "telegram", code: message.text, externalChat: message.externalChat }),
		);
		const link = linked
			? undefined
			: await database.system("telegram: route", (sql) => linkFor(sql, "telegram", message.externalChat));
		if (link) {
			// "Mentions only": the rest of the group's talk is not for the bot.
			if (link.mode === "mentions" && message.mentioned === false) continue;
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
				: linked.mode === "mentions"
					? "Linked. Mention me or reply to me here to reach your bot. To have it follow the whole chat, choose Listen in KnightCode Bots, Settings, Chat apps."
					: "Linked. Your messages here now go to your bot.",
		);
	}
}

/** The owner's DMs with the Slack app go to the bot they linked ("Link DMs"). */
export async function slackDirect(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	for (const message of messages) {
		const link = await routing.database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
		if (link) await routing.toBot(link, message, { outside: false });
	}
}

/**
 * A post in a Slack channel. Mentioning the app with a link code from Settings links the channel (Mentions only to
 * start); in a linked channel, Mentions only passes what names the app, Listen passes everything. Only the owner who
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
			await routing.slack.send(linked, {
				text: "Linked. Mention me here to reach your bot. To have it follow the whole channel, choose Listen in KnightCode Bots, Settings, Chat apps.",
			});
			return;
		}
	}
	const link = await database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
	if (!link || (link.mode === "mentions" && !message.mentioned)) return;
	if (message.externalUser.startsWith("bot:") && !message.mentioned) return;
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
 * Mail to a bot's address. Bounce reports count against the account's sending health. The sender becomes a
 * correspondent (replies to them are not capped). Every mail is kept in the bot's inbox. Matching email routines fire;
 * otherwise mail from the owner or from someone the account's bots wrote to goes to the bot's thread as outside text,
 * and the bot's answer is a reply. Anyone else's mail only waits in the inbox, so a stranger cannot start (and spend)
 * a run. Whether it reached a bot.
 */
export async function receiveMail(
	routing: Pick<ChannelRouting, "database" | "toBot" | "mailRoutines" | "files">,
	mail: InboundMail,
): Promise<boolean> {
	const { database } = routing;
	const bot = await database.system("mail: route", (sql) => addressOwner(sql, addressOf(mail.to)));
	if (!bot) return false;
	const from = addressOf(mail.from);
	const headers = mailHeaders(mail.raw);
	if (/^(mailer-daemon|postmaster)@/i.test(from) || /multipart\/report/i.test(headers.get("content-type") ?? "")) {
		await database.account(bot.accountId, (sql) => recordBounce(sql, bot.accountId));
		return true;
	}
	const messageId = headers.get("message-id");
	// A redelivered mail is the same mail: kept once, and it starts nothing twice.
	if (messageId && (await database.account(bot.accountId, (sql) => mailKept(sql, bot.botId, messageId)))) return true;
	// As the Worker's email handler: at most 2 MB of mail read, 200,000 characters of it kept.
	const attachments = mailAttachments(mail.raw);
	// Small text files are part of what the mail says, as a text file the owner attaches in the chat is.
	const text = (mailText(mail.raw.slice(0, 2_000_000)) + inlineTexts(attachments)).slice(0, 200_000);
	const subject = headers.get("subject") ?? "";
	// Asked before the sender becomes a correspondent: writing first is not being written to.
	const known = await database.account(bot.accountId, async (sql) => {
		const known = await mayStartBot(sql, bot.accountId, from);
		await recordCorrespondent(sql, bot.accountId, from);
		return known;
	});
	// A matching email routine takes the mail; otherwise a known sender's goes to the bot's thread.
	const routed = routing.mailRoutines ? (await routing.mailRoutines(bot.botId, mail)) > 0 : false;
	const started = routed || known;
	const references = (headers.get("references") ?? "").split(/\s+/).filter(Boolean);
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
	if (!started || routed) return true;
	await routing.toBot(
		{ channel: "email", externalChat: from, accountId: bot.accountId, botId: bot.botId, mode: "direct" },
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
