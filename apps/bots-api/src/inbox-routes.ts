// The inbox routes (spec sections 15 and 20): the inbox and tasks, the catch-up after time away and Web Push
// subscriptions. Copied from the Worker's api/work.ts (listInbox to updateTask), api/account.ts (getCatchUp) and
// worker.ts (the push routes); their edges changed to
// bots-core's inbox in the account's scope and the inbox's edges (needs-you events, the owner's pushes).
import type { Principal } from "@knightcode/bots-core/auth";
import { touch } from "@knightcode/bots-core/account";
import { addSubscription, AWAY_MS, Inbox, type PushSubscription, removeSubscription } from "@knightcode/bots-core/inbox";
import { cardAnswerNote, findCard, patchCard } from "@knightcode/bots-core/threads";
import { needsYouChanged, resolveInboxItem } from "@knightcode/bots-adapters";
import { appendAccountEvent } from "@knightcode/bots-db";
import type { Sql } from "@knightcode/bots-ports";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const inInbox = <T>(deps: RouteDependencies, principal: Principal, work: (inbox: Inbox, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, (sql) => work(new Inbox(sql, principal.accountId), sql));

export const INBOX_HANDLERS: Handlers = {
	listInbox: async (deps, principal) =>
		inInbox(deps, principal, async (inbox) => ({ items: await inbox.list({ includeDone: true }), tasks: await inbox.tasks() })),
	markInboxRead: async (deps, principal) => {
		const items = await inInbox(deps, principal, (inbox) => inbox.markAllRead());
		for (const item of items) await appendAccountEvent(deps.pool, principal.accountId, { kind: "inbox", item });
		return { marked: items.length };
	},
	updateInboxItem: async (deps, principal, { id, pinned, done, read }) => {
		const item = await inInbox(deps, principal, (inbox) =>
			inbox.mark(id, { ...(pinned !== undefined ? { pinned } : {}), ...(done !== undefined ? { done } : {}), ...(read !== undefined ? { read } : {}) }),
		);
		if (!item) throw notFound(`inbox item ${id}`);
		if (done !== undefined) await needsYouChanged(deps.inbox, principal.accountId, [item.botId]);
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "inbox", item });
		return item;
	},
	createTask: async (deps, principal, { title, ownerBotId, due }) =>
		inInbox(deps, principal, (inbox) => inbox.addTask({ title, source: "user", ...(ownerBotId ? { ownerBotId } : {}), ...(due !== undefined ? { due } : {}) })),
	updateTask: async (deps, principal, { id, title, status, due }) => {
		const task = await inInbox(deps, principal, (inbox) =>
			inbox.updateTask(id, { ...(title !== undefined ? { title } : {}), ...(status ? { status } : {}), ...(due !== undefined ? { due } : {}) }),
		);
		if (!task) throw notFound(`task ${id}`);
		return task;
	},
	/** The catch-up for the time the owner was away (none when they were not away long); the visit itself counts. */
	getCatchUp: async (deps, principal) => {
		const { since, items } = await inInbox(deps, principal, async (inbox, sql) => {
			const now = Date.now();
			const seen = await touch(sql, principal.accountId, now);
			// Since the owner was last here (an account never seen: the last four hours, the catch-up's own window).
			const since = seen === now ? now - AWAY_MS : seen;
			return { since, items: await inbox.since(since) };
		});
		if (items.length === 0) return { catchUp: null };
		return {
			catchUp: {
				since,
				summary: `${items.length} update${items.length === 1 ? "" : "s"} while you were away.`,
				finished: items.filter((item) => item.kind === "review"),
				waiting: items.filter((item) => item.kind === "approval" || item.kind === "question"),
				failed: items.filter((item) => item.kind === "failure"),
			},
		};
	},
	getPushKey: async (deps) => ({ publicKey: deps.inbox.push?.publicKey ?? "" }),
	subscribePush: async (deps, principal, { subscription }) => {
		try {
			await deps.database.account(principal.accountId, (sql) => addSubscription(sql, principal.accountId, subscription as PushSubscription));
		} catch (error) {
			throw new HttpError(400, "bad_subscription", error instanceof Error ? error.message : "not a push subscription");
		}
		return { ok: true };
	},
	unsubscribePush: async (deps, principal, { endpoint }) => {
		await deps.database.account(principal.accountId, (sql) => removeSubscription(sql, endpoint));
		return { ok: true };
	},
};
