// The group routes (spec section 11): the account's group chats (members, lead, turn budget, sidebar flags) and their
// threads, and the exchange behind a bot's "Messaged"/"Message from" row. Copied from the Worker's api/groups.ts and
// the bot object's `exchange`; their edges changed to bots-core's groups in the account's scope.
import type { Principal } from "@knightcode/bots-core/auth";
import { AccountState } from "@knightcode/bots-core/account";
import { ownedBot } from "@knightcode/bots-core/bots";
import { createGroup, deleteGroup, groupOf, MAX_MEMBERS, MIN_MEMBERS, updateGroup } from "@knightcode/bots-core/groups";
import { hostEntries, hostEntry } from "@knightcode/bots-core/threads";
import { GROUP_REACTIONS, groupChanged, groupView } from "@knightcode/bots-adapters";
import { updateDoc } from "@knightcode/bots-core/account";
import { type Reactions, toggleReaction } from "@knightcode/bots-core/threads";
import type { Group } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

/** The group, or 404. */
const groupFor = async (deps: RouteDependencies, principal: Principal, groupId: string): Promise<Group> => {
	const group = await inAccount(deps, principal, (sql) => groupOf(sql, principal.accountId, groupId));
	if (!group) throw notFound(`group ${groupId}`);
	return group;
};

/** The group as it now is, after its open apps heard of the change. */
const changed = async (deps: RouteDependencies, principal: Principal, groupId: string): Promise<Group> => {
	await groupChanged(deps, principal.accountId, groupId);
	return groupFor(deps, principal, groupId);
};

export const GROUP_HANDLERS: Handlers = {
	createGroup: async (deps, principal, { name, memberIds, leadId }) => {
		if (memberIds.length < MIN_MEMBERS || memberIds.length > MAX_MEMBERS) throw new HttpError(400, "invalid", `a group has ${MIN_MEMBERS} to ${MAX_MEMBERS} bots`);
		if (!memberIds.includes(leadId)) throw new HttpError(400, "invalid", "the lead must be a member");
		const id = await inAccount(deps, principal, async (sql) => {
			for (const botId of memberIds) await ownedBot(sql, botId);
			return createGroup(sql, principal.accountId, { name, memberIds, leadId });
		});
		return changed(deps, principal, id);
	},
	getGroup: async (deps, principal, { groupId }) => groupFor(deps, principal, groupId),
	updateGroup: async (deps, principal, { groupId, name, memberIds, leadId, turnBudget, autoAnswer, pinned }) => {
		const group = await groupFor(deps, principal, groupId);
		const members = memberIds ?? group.memberIds;
		if (!members.includes(leadId ?? group.leadId)) throw new HttpError(400, "invalid", "the lead must be a member");
		await inAccount(deps, principal, async (sql) => {
			for (const botId of memberIds ?? []) await ownedBot(sql, botId);
			await updateGroup(sql, group, { ...(name !== undefined ? { name } : {}), ...(leadId !== undefined ? { leadId } : {}), ...(memberIds ? { memberIds } : {}), ...(turnBudget !== undefined ? { turnBudget } : {}) });
			if (pinned !== undefined || autoAnswer !== undefined)
				await new AccountState(sql, principal.accountId).setGroupFlags(groupId, {
					...(pinned !== undefined ? { pinned } : {}),
					...(autoAnswer !== undefined ? { autoAnswer } : {}),
				});
		});
		return changed(deps, principal, groupId);
	},
	deleteGroup: async (deps, principal, { groupId }) => {
		await groupFor(deps, principal, groupId);
		await inAccount(deps, principal, (sql) => deleteGroup(sql, groupId));
		return { ok: true };
	},
	reactInGroup: async (deps, principal, { groupId, entryId, emoji }) => {
		await groupFor(deps, principal, groupId);
		const view = await groupView(deps, principal.accountId, groupId, undefined, Number.MAX_SAFE_INTEGER);
		if (!view.entries.some((entry) => entry.id === entryId)) throw new HttpError(404, "not_found", `no message ${entryId}`);
		await deps.database.account(principal.accountId, (sql) =>
			updateDoc<Record<string, Reactions>>(sql, principal.accountId, GROUP_REACTIONS, () => ({}), (all) => ({
				...all,
				[groupId]: toggleReaction(all[groupId] ?? {}, entryId, emoji),
			})),
		);
		// The group's open chats show the reaction at once.
		await groupChanged(deps, principal.accountId, groupId);
		return { ok: true };
	},
	getGroupHistory: async (deps, principal, { groupId, before, limit }) => {
		await groupFor(deps, principal, groupId);
		return groupView(deps, principal.accountId, groupId, before, limit);
	},
	/** A "Messaged <bot>" row's exchange, read-only: every message between this bot and that one, oldest first. */
	getExchange: async (deps, principal, { botId, entryId }) =>
		inAccount(deps, principal, async (sql) => {
			await ownedBot(sql, botId);
			const row = await hostEntry(sql, botId, entryId);
			if (row?.kind !== "bot-message") throw notFound(`bot message ${entryId}`);
			const messages = (await hostEntries(sql, botId))
				.flatMap((entry) => (entry.kind === "bot-message" && entry.peerBotId === row.peerBotId ? [entry] : []))
				.map((entry) => ({ from: entry.direction === "to" ? botId : entry.peerBotId, intent: entry.intent, text: entry.text, createdAt: entry.createdAt }));
			return { peerBotId: row.peerBotId, messages };
		}),
};
