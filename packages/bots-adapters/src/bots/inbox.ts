// The inbox's edges (spec sections 15 and 20): an item added or cleared tells the account's clients whether its bot now
// waits on the owner; a bot finishing or needing input pushes to the owner's devices, held while they are active and
// sent as one push once they are away (`push-flush:<account>`, due when their activity runs out). Copied from the
// user object's inbox and notification methods (inboxAdd to badgeCount); their edges changed to the account's
// Postgres scope, the account events and the worker's job.
import { AccountState } from "@knightcode/bots-core/account";
import { SettingsStore } from "@knightcode/bots-core/bots";
import {
	activeUntil,
	hold,
	Inbox,
	type InboxInput,
	isActive,
	markPresence,
	type NotifyLevel,
	previewsAllowed,
	pushFor,
	removeSubscription,
	sendPush,
	subscriptions,
	takeHeld,
} from "@knightcode/bots-core/inbox";
import { appendAccountEvent } from "@knightcode/bots-db";
import type { InboxItem } from "@knightcode/bots-protocol";
import { type Database, jobKeys } from "@knightcode/bots-ports";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";

/** The VAPID keys pushes are signed with. */
export interface PushKeys {
	publicKey: string;
	privateKey: string;
	subject: string;
}

/** What the inbox's edges run on. */
export interface BotInboxConfig {
	pool: pg.Pool;
	database: Database;
	/** The push-flush job, due when the owner's activity runs out. */
	jobs: Pick<JobAdder, "add">;
	/** Undefined: Web Push is not set up, and held pushes are dropped when they would go out. */
	push?: PushKeys;
}

/** Adds an item to the owner's inbox; its bot's sidebar row hears whether it now waits on them. */
export async function addInboxItem(config: BotInboxConfig, accountId: string, item: InboxInput): Promise<InboxItem> {
	const added = await config.database.account(accountId, (sql) => new Inbox(sql, accountId).add(item));
	await needsYouChanged(config, accountId, [added.botId]);
	return added;
}

/** Answering a card anywhere clears its inbox item: an approval's by its id, any other card's by its entry. */
export async function resolveInboxItem(
	config: BotInboxConfig,
	accountId: string,
	card: { approvalId: string } | { entryId: string },
): Promise<void> {
	const botIds = await config.database.account(accountId, (sql) => {
		const inbox = new Inbox(sql, accountId);
		return "approvalId" in card ? inbox.resolveApproval(card.approvalId) : inbox.resolveEntry(card.entryId);
	});
	await needsYouChanged(config, accountId, botIds);
}

/** Tells open apps whether these bots now wait on the owner (an inbox card opened or closed). */
export async function needsYouChanged(
	config: BotInboxConfig,
	accountId: string,
	botIds: Iterable<string>,
): Promise<void> {
	const unique = [...new Set(botIds)];
	if (unique.length === 0) return;
	const { waiting, flags } = await config.database.account(accountId, async (sql) => ({
		waiting: await new Inbox(sql, accountId).waiting(),
		flags: (await new AccountState(sql, accountId).sidebar()).bots,
	}));
	for (const botId of unique)
		await appendAccountEvent(config.pool, accountId, {
			kind: "bot-status",
			botId,
			needsYou: waiting.has(botId) || (flags[botId]?.needsYou ?? false),
		});
}

/** A bot finished or needs input: pushed now if the owner is away, else held until they are. */
export async function notifyOwner(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	kind: "finish" | "input",
	text?: string,
): Promise<void> {
	const held = await config.database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const level: NotifyLevel = settings.notify ?? "input";
		const push = pushFor(
			{ botId, botName: settings.name, kind, level, ...(text ? { text } : {}) },
			await previewsAllowed(sql, accountId),
		);
		if (push) await hold(sql, accountId, push);
		return push !== undefined;
	});
	if (held) await flushPushes(config, accountId);
}

/** Activity in some app (or leaving it). Pushes wait while active and go out once the owner is away. */
export async function ownerPresence(
	config: BotInboxConfig,
	accountId: string,
	active: boolean,
	now = Date.now(),
): Promise<void> {
	const until = await config.database.account(accountId, (sql) => markPresence(sql, accountId, active, now));
	if (active)
		await config.jobs.add(
			"push-flush",
			{ accountId },
			{ jobKey: jobKeys.pushFlush(accountId), runAt: new Date(until) },
		);
	else await flushPushes(config, accountId, now);
}

/**
 * Sends what is held as one push, unless the owner is still active (then the flush job comes back when they leave).
 * The held pushes are taken in one transaction, so two flushes at once send them once.
 */
export async function flushPushes(config: BotInboxConfig, accountId: string, now = Date.now()): Promise<void> {
	const taken = await config.database.account(accountId, async (sql) => {
		if (await isActive(sql, accountId, now))
			return { kind: "active" as const, until: await activeUntil(sql, accountId) };
		const push = await takeHeld(sql);
		return { kind: "send" as const, push, subscriptions: push && config.push ? await subscriptions(sql) : [] };
	});
	if (taken.kind === "active") {
		await config.jobs.add(
			"push-flush",
			{ accountId },
			{ jobKey: jobKeys.pushFlush(accountId), runAt: new Date(taken.until) },
		);
		return;
	}
	if (!taken.push || !config.push) return;
	for (const subscription of taken.subscriptions) {
		const result = await sendPush(subscription, taken.push, config.push).catch(() => "failed" as const);
		if (result === "gone")
			await config.database.account(accountId, (sql) => removeSubscription(sql, subscription.endpoint));
	}
}

/** The VAPID keys from the environment, or undefined when Web Push is not set up. */
export function pushKeysFrom(env: Record<string, string | undefined>): PushKeys | undefined {
	const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = env;
	return publicKey && privateKey
		? { publicKey, privateKey, subject: env.VAPID_SUBJECT ?? "mailto:support@knightcode.dev" }
		: undefined;
}
