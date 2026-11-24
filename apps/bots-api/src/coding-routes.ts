// The coding runs' routes (spec section 12): Settings > Coding (the model coding runs use, the signed-in providers, the
// GitHub App's installations) and the owner's Stop; the two routes a run on the computer calls are app.ts's
// (`mountCodingRuns`). Copied from the Worker's api/settings.ts (getCodingSettings, setCodingModel) and the user
// object's codingSettings; their edges changed to bots-core's runs, the account's credential store and the GitHub
// provider.
import { type BotCodingConfig, stopCodingRun } from "@knightcode/bots-adapters";
import { appUrl, installationDetails, userInstallations } from "@knightcode/bots-adapters/providers/source-control/github";
import type { Principal } from "@knightcode/bots-core/auth";
import { listModels, ownedBot } from "@knightcode/bots-core/bots";
import { codingModel, codingSignIn, setCodingModel, signedInProviders } from "@knightcode/bots-core/runs";
import type { CodingSettings } from "@knightcode/bots-protocol";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the coding routes run on: the coding runs' config (with the GitHub App, when this server has one). */
export interface CodingRoutes {
	config: BotCodingConfig;
}

/** Settings > Coding: the coding model, the providers a run can use, and the GitHub App's installations here. */
async function codingSettings(deps: RouteDependencies, principal: Principal): Promise<CodingSettings> {
	const { accountId } = principal;
	const app = deps.codingRoutes.config.githubApp;
	const signedIn = await signedInProviders(deps.credentials(accountId));
	const read = () =>
		deps.database.account(accountId, async (sql) => ({
			model: await codingModel(sql, accountId),
			subjects: (await sql.query<{ subject: string }>("SELECT subject FROM identities WHERE provider = 'github'")).rows.map((row) => row.subject),
			installations: (await sql.query<{ installation_id: string }>("SELECT installation_id FROM source_control_installations")).rows,
		}));
	let { model, subjects, installations } = await read();
	// Installed before the owner linked their GitHub sign-in: its event named no account here, so it is found now.
	if (installations.length === 0 && subjects.length > 0 && app) {
		const found = (await Promise.all(subjects.map((subject) => userInstallations(app, subject).catch(() => [])))).flat();
		if (found.length > 0) {
			await deps.database.account(accountId, async (sql) => {
				for (const id of found)
					await sql.query("INSERT INTO source_control_installations (installation_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, accountId]);
			});
			({ model, subjects, installations } = await read());
		}
	}
	const linked = subjects.length > 0;
	const details = await Promise.all(installations.map((row) => installationDetails(app, row.installation_id).catch(() => undefined)));
	const page = await appUrl(app).catch(() => undefined);
	return {
		...(model ? { model } : {}),
		signedIn,
		...(page ? { installUrl: `${page}/installations/new` } : {}),
		githubLinked: linked,
		installations: details.filter((item): item is NonNullable<typeof item> => item !== undefined),
	};
}

export const CODING_HANDLERS: Handlers = {
	getCodingSettings: async (deps, principal) => codingSettings(deps, principal),
	setCodingModel: async (deps, principal, { model }) => {
		if (model) {
			// Only a model of a provider this account signed in to, which the account has.
			if ((await codingSignIn(deps.credentials(principal.accountId), model.provider)) !== "oauth")
				throw new HttpError(400, "invalid", "Pick a model from a provider you signed in to.");
			const known = (await listModels(deps.models, deps.credentials(principal.accountId))).some(
				(item) => item.provider === model.provider && item.modelId === model.modelId,
			);
			if (!known) throw new HttpError(400, "invalid", "That model is not available to this account.");
		}
		await deps.database.account(principal.accountId, (sql) =>
			setCodingModel(sql, principal.accountId, model ? { provider: model.provider, modelId: model.modelId, ...(model.thinking ? { thinking: model.thinking } : {}) } : null),
		);
		return codingSettings(deps, principal);
	},
	stopCodingRun: async (deps, principal, { botId, runId }) => {
		await deps.database.account(principal.accountId, (sql) => ownedBot(sql, botId));
		await stopCodingRun(deps.codingRoutes.config, principal.accountId, runId);
		return { ok: true as const };
	},
};
