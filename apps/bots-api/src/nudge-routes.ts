// The automatic preparation routes: the account's settings (pause, the notification rule, quiet hours, the monthly
// allowance and what it spent), a bot's prepared work and its sources' coverage, one matter's page, and the owner's
// answers from its buttons. Learned from the reference project's /api/prepared and its preferences.
import { ownedBot } from "@knightcode/bots-core/bots";
import { preparationSettings, spentThisMonth, updatePreparationSettings } from "@knightcode/bots-core/nudges";
import { controlPrepared, getPrepared, preparedView } from "@knightcode/bots-adapters";
import type { Handlers } from "./routes.ts";
import { HttpError } from "./routes.ts";

export const NUDGE_HANDLERS: Handlers = {
	getPreparationSettings: async (deps, principal) =>
		deps.database.account(principal.accountId, async (sql) => ({
			settings: await preparationSettings(sql, principal.accountId),
			spentUsd: Math.round((await spentThisMonth(sql, principal.accountId)) * 100) / 100,
		})),
	updatePreparationSettings: async (deps, principal, patch) =>
		deps.database.account(principal.accountId, (sql) =>
			updatePreparationSettings(
				sql,
				principal.accountId,
				Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
			),
		),
	listPrepared: async (deps, principal, { botId }) => {
		await deps.database.account(principal.accountId, (sql) => ownedBot(sql, botId)).catch(() => {
			throw new HttpError(404, "not_found", `no bot ${botId}`);
		});
		return preparedView(deps.nudges, principal.accountId, botId);
	},
	getPrepared: async (deps, principal, { id }) => {
		const work = await getPrepared(deps.nudges, principal.accountId, id);
		if (!work) throw new HttpError(404, "not_found", "This prepared work is unavailable.");
		return work;
	},
	controlPrepared: async (deps, principal, { id, action, minutes }) => {
		if (action === "snooze" && minutes === undefined) throw new HttpError(400, "bad_request", "snooze needs minutes");
		const work = await controlPrepared(
			deps.nudges,
			principal.accountId,
			id,
			action === "snooze" ? { action, minutes: minutes! } : { action },
		);
		if (!work) throw new HttpError(404, "not_found", "This prepared work is unavailable.");
		return work;
	},
};
