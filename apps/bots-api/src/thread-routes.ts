// What the owner does to a bot's thread besides writing in it: reacting to a message, clearing the chat, answering a
// card (a skill draft saved or discarded, a requested secret added or declined, the bot's settings change undone), and
// a link's preview. Copied from the Worker's api/threads.ts and the bot object's react, clearConversation, answerCard
// and saveSkillDraft; their edges changed to the account's Postgres scope, the bot's queued input (a clear reaches the
// process holding the bot) and the fanout.
import { publicOnlyFetch, queueInput, releaseTakeover, resolveInboxItem, undoOwnSettings } from "@knightcode/bots-adapters";
import type { Principal } from "@knightcode/bots-core/auth";
import { botEntity, meta, ownedBot, setMeta } from "@knightcode/bots-core/bots";
import { metaSavedSteps, readSavedSteps, savedStepsEntity } from "@knightcode/bots-core/computers";
import { guardedFetch } from "@knightcode/bots-core/connectors";
import { SkillLibrary, Teaching } from "@knightcode/bots-core/skills";
import {
	cardAnswerNote,
	decodeEntities,
	hostEntries,
	hostEntry,
	patchCard,
	toggleReaction,
} from "@knightcode/bots-core/threads";
import { vaultList, vaultPut } from "@knightcode/bots-core/vault";
import { appendAccountEvent, publish, topics } from "@knightcode/bots-db";
import { type Card, type PinnedMessage, PINS_MAX, previewLine } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { type Handlers, HttpError, type RouteDependencies } from "./routes.ts";

/** The chat's pins, newest first (none when unset or unreadable). */
async function readPins(sql: Sql, botId: string): Promise<PinnedMessage[]> {
	try {
		const pins = JSON.parse((await meta(sql, botId, "pins")) || "[]") as unknown;
		return Array.isArray(pins) ? (pins as PinnedMessage[]) : [];
	} catch {
		return [];
	}
}

export const THREAD_HANDLERS: Handlers = {
	listPins: async (deps, principal, { botId }) => ({ pins: await inBot(deps, principal, botId, (sql) => readPins(sql, botId)) }),
	listSavedSteps: async (deps, principal, { botId }) => ({
		savedSteps: (await inBot(deps, principal, botId, (sql) => readSavedSteps(sql, botId))).map(savedStepsEntity),
	}),
	pointOnScreen: async (deps, principal, { botId, x, y }) => {
		await inBot(deps, principal, botId, async () => undefined);
		const found = await deps.pointAt(principal.accountId, botId, x, y);
		return {
			...(found.url ? { url: found.url } : {}),
			...(found.title ? { title: found.title } : {}),
			...(found.element ? { element: found.element } : {}),
			...(found.error || !found.element ? { reason: found.error ?? "Nothing on the page is there." } : {}),
		};
	},
	stopTabRecording: async (deps, principal, { botId }) => {
		// Only the owner's own bot.
		await inBot(deps, principal, botId, async () => undefined);
		await deps.finishRecording(principal.accountId, botId);
		return { ok: true };
	},
	deleteSavedSteps: async (deps, principal, { botId, id }) => {
		const gone = await inBot(deps, principal, botId, (sql) =>
			metaSavedSteps((work) => work(sql), principal.accountId, botId).forget(id),
		);
		if (!gone) throw new HttpError(404, "not_found", "Those saved steps are gone.");
		return { ok: true };
	},
	pinMessage: async (deps, principal, { botId, entryId, text, mine, at }) => ({
		pins: await inBot(deps, principal, botId, async (sql) => {
			const pin: PinnedMessage = { entryId, text: previewLine(text, 300), mine, at, pinnedAt: Date.now() };
			const pins = [pin, ...(await readPins(sql, botId)).filter((entry) => entry.entryId !== entryId)].slice(0, PINS_MAX);
			await setMeta(sql, principal.accountId, botId, "pins", JSON.stringify(pins));
			return pins;
		}),
	}),
	unpinMessage: async (deps, principal, { botId, entryId }) => ({
		pins: await inBot(deps, principal, botId, async (sql) => {
			const pins = (await readPins(sql, botId)).filter((entry) => entry.entryId !== entryId);
			await setMeta(sql, principal.accountId, botId, "pins", JSON.stringify(pins));
			return pins;
		}),
	}),
	react: async (deps, principal, { botId, entryId, emoji }) => {
		await inBot(deps, principal, botId, async (sql) => {
			const reactions = JSON.parse((await meta(sql, botId, "reactions")) || "{}");
			await setMeta(sql, principal.accountId, botId, "reactions", JSON.stringify(toggleReaction(reactions, entryId, emoji)));
		});
		await deps.cardsChanged(principal.accountId, botId);
		return { ok: true };
	},
	/**
	 * The owner's fresh start: the model's context begins again (its old entries stay as history the bot can search),
	 * the chat shows nothing older, and waiting cards and approvals are closed. Notes, skills, files and settings are
	 * untouched. Not while the bot is working: its run would land in the new chat.
	 */
	clearConversation: async (deps, principal, { botId }) => {
		const { approvals, cards } = await inBot(deps, principal, botId, async (sql) => {
			if ((await meta(sql, botId, "status")) === "working")
				throw new HttpError(409, "busy", "The bot is working. Stop it first, then clear the chat.");
			// Approvals from the old chat can no longer be answered into it.
			const approvals = (
				await sql.query<{ id: string }>(
					"UPDATE approvals SET state = 'expired' WHERE bot_id = $1 AND state = 'pending' RETURNING id",
					[botId],
				)
			).rows.map((row) => row.id);
			const cards = (await hostEntries(sql, botId)).filter((entry) => entry.kind === "card").map((entry) => entry.id);
			await setMeta(sql, principal.accountId, botId, "cleared_at", String(Date.now()));
			await setMeta(sql, principal.accountId, botId, "last_preview", "");
			// Pins point at messages the chat no longer shows.
			await setMeta(sql, principal.accountId, botId, "pins", "[]");
			await queueInput(sql, principal.accountId, botId, { kind: "clear", requestId: `clear:${crypto.randomUUID()}` });
			return { approvals, cards };
		});
		// Their inbox items go with them, and so do those of the old chat's question and takeover cards.
		for (const approvalId of approvals) await resolveInboxItem(deps.inbox, principal.accountId, { approvalId });
		for (const entryId of cards) await resolveInboxItem(deps.inbox, principal.accountId, { entryId });
		// A takeover request from the old chat no longer keeps the computer awake.
		await releaseTakeover(deps.computerRoutes.config, deps.database, principal.accountId, botId);
		await publish(deps.pool, { topic: topics.botWork(botId) });
		await deps.cardsChanged(principal.accountId, botId);
		await botChanged(deps, principal, botId);
		return { ok: true };
	},
	discardSkillDraft: async (deps, principal, { botId, entryId }) => {
		await answerCard(deps, principal, botId, entryId, (card) =>
			card.type === "skill-draft" ? { ...card, state: "discarded" } : undefined,
		);
		// The demonstration a draft came from goes with its answer.
		await inBot(deps, principal, botId, (sql) => new Teaching(sql, principal.accountId, botId).forgetDrafted());
		return { ok: true };
	},
	saveSkillDraft: async (deps, principal, { botId, entryId, ...draft }) => {
		const skill = await inBot(deps, principal, botId, async (sql) => {
			const card = await cardOf(sql, botId, entryId);
			if (card.type !== "skill-draft") throw new HttpError(400, "invalid", "that card is not a skill draft");
			const library = new SkillLibrary(sql, principal.accountId);
			// A proposal to improve one of the bot's own skills changes it, while it is still that bot's.
			const target = card.proposed?.updates ? await library.get(card.proposed.updates) : undefined;
			const saved =
				target?.scope === "bot" && target.botId === botId
					? await library.update(target.id, draft)
					: await library.add({ ...draft, scope: "bot", botId });
			await patchCard(sql, botId, entryId, () => ({ ...card, state: "saved" }));
			await new Teaching(sql, principal.accountId, botId).forgetDrafted();
			return saved;
		});
		await deps.cardsChanged(principal.accountId, botId);
		return skill;
	},
	answerSecretRequest: async (deps, principal, { botId, entryId, value, username, once, savedId, myself }) => {
		const answered = await inBot(deps, principal, botId, async (sql) => {
			const card = await cardOf(sql, botId, entryId);
			if (card.type !== "secret-request") throw new HttpError(400, "invalid", "that card does not request a secret");
			if (card.state !== "open") return undefined;
			if (myself) {
				await patchCard(sql, botId, entryId, () => ({ ...card, state: "myself" }));
				return { card, note: `The owner will sign in to ${card.origin} on your screen themselves. Ask them to take control with request_takeover now, saying the sign-in is theirs to do, and go on once they hand it back.` };
			}
			// A login already saved for the site: only one the card offered, still in the vault.
			if (savedId) {
				const login = card.saved?.find((offered) => offered.id === savedId);
				const item = login && (await vaultList(sql)).find((candidate) => candidate.id === savedId && candidate.kind === "login");
				if (!login || !item) throw new HttpError(400, "invalid", "that login is not offered here");
				await patchCard(sql, botId, entryId, () => ({ ...card, state: "chosen", chose: item.name }));
				return {
					card,
					note: `The owner chose the saved login "${item.name}" for ${card.origin}: vault item ${item.id}${item.fields ? `, fields ${item.fields.join(", ")}` : ""}. Fill it with browser_act (vaultItem and field); you never see its values.`,
				};
			}
			// The value is sealed in the vault at once and never stored here; a one-task value is deleted when the task
			// ends, as a one-time code always is. A login's value is its password, kept with its username as named fields.
			const forTask = once || card.kind === "code";
			let saved: { id: string } | undefined;
			if (value) {
				const kind = card.kind === "code" ? "login" : card.kind;
				const sealed =
					card.kind === "login" ? JSON.stringify({ username: username ?? "", password: value }) : card.kind === "code" ? JSON.stringify({ code: value }) : value;
				saved = await vaultPut(sql, deps.kek, principal.accountId, {
					kind,
					name: card.name,
					origin: card.origin,
					value: sealed,
				} as Parameters<typeof vaultPut>[3]);
				if (forTask)
					await setMeta(
						sql,
						principal.accountId,
						botId,
						"once_secrets",
						JSON.stringify([...(JSON.parse((await meta(sql, botId, "once_secrets")) || "[]") as string[]), saved.id]),
					);
			}
			await patchCard(sql, botId, entryId, () => ({ ...card, state: !value ? "dismissed" : forTask ? "once" : "saved" }));
			const note = !value
				? `The owner chose not to add ${card.name}. Go on without it, or tell them what you could not do.`
				: card.kind === "code"
					? `The owner gave the code for ${card.origin}: fill it with browser_act, vaultItem ${saved!.id} and field "code" (you never see it). It is deleted when this task ends.`
					: card.kind === "login"
						? `The owner added the login ${card.name} for ${card.origin}: vault item ${saved!.id}, fields username and password${forTask ? ", for this task only" : ""}. Fill both with browser_act (vaultItem and field); you never see them.`
						: `The owner added ${card.name} (${card.kind}, ${card.origin}) to the vault${forTask ? "; it is for this task only and is deleted when the task ends" : ""}. Use it now.`;
			return { card, note };
		});
		if (!answered) return { ok: true };
		await resolveInboxItem(deps.inbox, principal.accountId, { entryId });
		await deps.cardsChanged(principal.accountId, botId);
		// The bot asked and ended its turn: it hears the answer (never the value) and goes on.
		await deps.tellBot(principal.accountId, botId, cardAnswerNote(answered.note), `secret:${entryId}`);
		return { ok: true };
	},
	undoSettingsChange: async (deps, principal, { botId, entryId }) => {
		await inBot(deps, principal, botId, async (sql) => {
			if ((await cardOf(sql, botId, entryId)).type !== "settings-change")
				throw new HttpError(400, "invalid", "that card is not a settings change");
		});
		await undoOwnSettings(
			{ pool: deps.pool, database: deps.database, models: deps.models, kek: deps.kek, mailDomain: deps.channelRoutes.mailDomain },
			principal.accountId,
			botId,
		);
		await answerCard(deps, principal, botId, entryId, (card) =>
			card.type === "settings-change" ? { ...card, undone: true } : undefined,
		);
		return deps.database.account(principal.accountId, (sql) => botEntity(sql, principal.accountId, botId));
	},
	linkPreview: async (_deps, _principal, { url }) => {
		let host: string;
		try {
			host = new URL(url).host;
		} catch {
			throw new HttpError(400, "invalid", "not a URL");
		}
		// Public pages only, through the guarded fetch; a preview is a title at most.
		try {
			const response = await guardedFetch(url, { headers: { accept: "text/html" } }, { allowPrivate: [], fetch: publicOnlyFetch() });
			const html = (await response.text()).slice(0, 200_000);
			const metaTag = (name: string) =>
				new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`, "i").exec(html)?.[1];
			const rawTitle = metaTag("og:title") ?? /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
			const rawDescription = metaTag("og:description") ?? metaTag("description");
			const title = rawTitle && decodeEntities(rawTitle);
			const description = rawDescription && decodeEntities(rawDescription);
			return { ...(title ? { title } : {}), site: host, ...(description ? { description } : {}) };
		} catch {
			return { site: host };
		}
	},
};

/** `work` in the account's scope, once the bot is known to be the principal's. */
const inBot = <T>(deps: RouteDependencies, principal: Principal, botId: string, work: (sql: Sql) => Promise<T>) =>
	deps.database.account(principal.accountId, async (sql) => {
		await ownedBot(sql, botId);
		return work(sql);
	});

async function cardOf(sql: Sql, botId: string, entryId: string): Promise<Card> {
	const entry = await hostEntry(sql, botId, entryId);
	if (entry?.kind !== "card") throw new HttpError(404, "not_found", `no card ${entryId}`);
	return entry.card;
}

/** Changes one card of the bot, refused when the card takes no such answer; open views show the change. */
async function answerCard(
	deps: RouteDependencies,
	principal: Principal,
	botId: string,
	entryId: string,
	change: (card: Card) => Card | undefined,
): Promise<void> {
	await inBot(deps, principal, botId, async (sql) => {
		if (!change(await cardOf(sql, botId, entryId))) throw new HttpError(400, "invalid", "that card takes no such answer");
		await patchCard(sql, botId, entryId, change);
	});
	await deps.cardsChanged(principal.accountId, botId);
}

async function botChanged(deps: RouteDependencies, principal: Principal, botId: string): Promise<void> {
	const bot = await deps.database.account(principal.accountId, (sql) => botEntity(sql, principal.accountId, botId));
	await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
}
