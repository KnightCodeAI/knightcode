// The computer's routes (spec section 7): its state as the client shows it, the owner taking a bot's screen or handing
// it back, the setup script run on every fresh start, and a value typed into the bot's focused field that the bot never
// reads. Copied from the Worker's api/workspace.ts (computerFor and the computer's handlers); their edges changed to
// bots-adapters' computers and screens. The screen's page, modules and socket are raw routes (app.ts, sockets/).
import {
	type BotComputersConfig,
	computerClientState,
	CONTROL_HANDED_BACK,
	controlWaited,
	type Screens,
	setComputerControl,
	startMaintenance,
} from "@knightcode/bots-adapters";
import type { Principal } from "@knightcode/bots-core/auth";
import { ownedBot, SettingsStore } from "@knightcode/bots-core/bots";
import {
	botUserFor,
	computerMeta,
	computerName,
	holdsComputer,
	parseComputerName,
	setComputerMeta,
} from "@knightcode/bots-core/computers";
import { appendAccountEvent } from "@knightcode/bots-db";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the computer's routes run on. */
export interface ComputerRoutes {
	config: BotComputersConfig;
	screens: Screens;
}

/** The computer `botId` runs on: its own when the owner gave it one, else the shared one. Checks the bot is theirs. */
async function computerFor(deps: RouteDependencies, principal: Principal, botId: string | undefined): Promise<string> {
	if (!botId) return computerName(principal.accountId);
	return deps.database.account(principal.accountId, async (sql) => {
		const owned = await ownedBot(sql, botId);
		const settings = await new SettingsStore(sql, principal.accountId, owned).read();
		return computerName(principal.accountId, settings.privateComputer ? owned : undefined);
	});
}

export const COMPUTER_HANDLERS: Handlers = {
	getComputer: async (deps, principal, { botId }) =>
		computerClientState(deps.computerRoutes.config, await computerFor(deps, principal, botId)),
	getScreen: async (deps, principal, { botId, mode }) =>
		deps.computerRoutes.screens.issue(await computerFor(deps, principal, botId), botId, mode),
	// Its steps and its end reach the owner's open apps as the computer's state.
	runMaintenance: async (deps, principal, { action, botId }) =>
		startMaintenance(deps.computerRoutes.config, await computerFor(deps, principal, botId), action),
	setControl: async (deps, principal, { botId, take }) => {
		const computer = await computerFor(deps, principal, botId);
		const state = await setComputerControl(deps.computerRoutes.config, computer, botId, take);
		const privateBot = parseComputerName(computer).botId;
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "computer", state, ...(privateBot ? { botId: privateBot } : {}) });
		// Return to agent: a bot that tried its screen while the owner held it goes on with what it was doing.
		if (!take && (await controlWaited(deps.computerRoutes.config, computer, botId)))
			await deps.tellBot(principal.accountId, botId, CONTROL_HANDED_BACK, `control-back:${crypto.randomUUID()}`);
		return state;
	},
	getSetupScript: async (deps, principal, { botId }) => {
		const computer = await computerFor(deps, principal, botId);
		return { script: (await deps.database.account(principal.accountId, (sql) => computerMeta(sql, computer, "setup_script"))) ?? "" };
	},
	putSetupScript: async (deps, principal, { script, botId }) => {
		const computer = await computerFor(deps, principal, botId);
		await deps.database.account(principal.accountId, (sql) =>
			setComputerMeta(sql, principal.accountId, computer, "setup_script", script.slice(0, 100_000) || undefined),
		);
		return { script };
	},
	protectedInput: async (deps, principal, { botId, value }) => {
		const computer = await computerFor(deps, principal, botId);
		const provider = deps.computerRoutes.config.provider(computer);
		if (!(await deps.database.account(principal.accountId, (sql) => holdsComputer(sql, computer, botId))))
			throw new HttpError(409, "not_running", "The computer is not running for this bot.");
		if (!provider.desktop) throw new HttpError(501, "no_desktop", "This computer has no desktop.");
		await provider.desktop(computer, await botUserFor(botId), { action: "type", text: value });
		return { ok: true as const };
	},
};
