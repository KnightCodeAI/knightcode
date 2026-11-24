// The management tools (spec section 11), every bot's: list the user's bots and groups, create
// a bot, create and edit groups, organize the sidebar, edit a managed bot's profile, replace its instructions (passing
// the version read), set its model, and schedule a routine for it. A bot manages only bots it created or the user
// assigned to it. Replacing instructions or changing a model always asks the owner, with the full change, in every
// mode. The tools are offered only in runs the user started (the holder narrows the conversation's tools otherwise).
// They cannot delete bots, read or change credentials, or touch other bots. Copied from the Worker's team/fleet.ts;
// only its imports changed.
import { defineTool } from "@knightcode/durable";
import { arr, bool, num, obj, opt, str } from "@knightcode/schema";
import { type GateResult, gateResult } from "../actions/action-tools.ts";

export const FLEET_TOOL_NAMES = [
	"list_bots",
	"create_bot",
	"manage_group",
	"organize_sidebar",
	"edit_bot_profile",
	"replace_instructions",
	"set_bot_model",
	"schedule_routine",
	"archive_bot",
] as const;

export interface ManagedBot {
	id: string;
	name: string;
	purpose: string;
	managed: boolean;
	/** Only for bots this bot manages. */
	instructions?: string;
	instructionsVersion?: number;
}

export interface FleetDeps {
	listBots(): Promise<ManagedBot[]>;
	listGroups(): Promise<{ id: string; name: string; members: string[] }[]>;
	createBot(input: { name: string; purpose: string; instructions: string }): Promise<{ id: string; name: string }>;
	manageGroup(input: {
		groupId?: string;
		name: string;
		members: string[];
		lead?: string;
		rules?: string;
	}): Promise<{ id: string }>;
	organize(order: string[]): Promise<void>;
	editProfile(botId: string, patch: { name?: string; purpose?: string }): Promise<void>;
	/** Always becomes an approval card showing the full change. */
	proposeInstructions(botId: string, instructions: string, readVersion: number): Promise<GateResult>;
	proposeModel(botId: string, model: string): Promise<GateResult>;
	scheduleRoutine(
		botId: string,
		input: { name: string; prompt: string; cron: string; timeZone: string },
	): Promise<{ id: string }>;
	/** Archives (or restores) a managed bot; the owner can restore it from the archive. */
	archiveBot(botId: string, archived: boolean): Promise<void>;
}

/** Bots per list_bots page, and how much of each managed bot's instructions a page shows. */
export const BOTS_PER_PAGE = 25;
const PREVIEW_CHARS = 300;
/** Instructions longer than this would be cut when applied: refused instead, so the owner approves exactly what lands. */
export const INSTRUCTIONS_MAX = 20_000;

/** One page of the owner's bots, saying plainly when there are more and how to get them. */
export function botsPage(bots: ManagedBot[], offset = 0) {
	const start = Math.max(0, Math.floor(offset));
	const page = bots.slice(start, start + BOTS_PER_PAGE).map((bot) =>
		bot.instructions !== undefined && bot.instructions.length > PREVIEW_CHARS
			? {
					...bot,
					instructions: `${bot.instructions.slice(0, PREVIEW_CHARS)}…`,
					instructionsLength: bot.instructions.length,
				}
			: bot,
	);
	const end = start + page.length;
	return {
		bots: page,
		total: bots.length,
		...(end < bots.length
			? { more: `Showing bots ${start + 1}-${end} of ${bots.length}. Call list_bots with offset ${end} for the rest.` }
			: {}),
		...(page.some((bot) => "instructionsLength" in bot)
			? {
					note: "Instructions are shortened here; call list_bots with a botId to read one bot's in full before replacing them.",
				}
			: {}),
	};
}

const text = (value: unknown, isError = false) => ({
	output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
	...(isError ? { isError } : {}),
});
const safely = async (work: () => Promise<unknown>) => {
	try {
		return text(await work());
	} catch (error) {
		return text(error instanceof Error ? error.message : String(error), true);
	}
};
/** An approval-gated change: the gate's verdict as text, or the refusal (not their bot, stale version) as an error. */
const gated = async (propose: () => Promise<GateResult>) => {
	try {
		return gateResult(await propose());
	} catch (error) {
		return text(error instanceof Error ? error.message : String(error), true);
	}
};

export function fleetTools(deps: FleetDeps) {
	return [
		defineTool({
			name: "list_bots",
			description:
				"List the owner's bots and groups, 25 bots at a time (offset for more). With a botId: that bot alone, with its full instructions when you manage it.",
			// Behind tool_search with the other management tools, so it costs nothing on every request (as the reference project's
			// list_fleet); message_bot stays listed.
			deferred: true,
			parameters: obj({ botId: opt(str()), offset: opt(num()) }),
			execute: (args) =>
				safely(async () => {
					const bots = await deps.listBots();
					if (args.botId) {
						const bot = bots.find((candidate) => candidate.id === args.botId);
						if (!bot) throw new Error(`No bot ${args.botId}.`);
						return bot;
					}
					return { ...botsPage(bots, args.offset ?? 0), groups: await deps.listGroups() };
				}),
		}),
		defineTool({
			name: "create_bot",
			description: "Create a bot you will manage.",
			deferred: true,
			parameters: obj({ name: str(), purpose: str({ description: "One line: what it is for" }), instructions: str() }),
			execute: (args) => safely(() => deps.createBot(args)),
		}),
		defineTool({
			name: "manage_group",
			description:
				"Create a group chat (2 to 10 bots, by id or name; you may include yourself), or change one by its id.",
			deferred: true,
			parameters: obj({ groupId: opt(str()), name: str(), members: arr(str()), lead: opt(str()), rules: opt(str()) }),
			execute: (args) => safely(() => deps.manageGroup(args)),
		}),
		defineTool({
			name: "organize_sidebar",
			description: "Order the owner's bots in the sidebar (ids, first to last).",
			deferred: true,
			parameters: obj({ order: arr(str()) }),
			execute: (args) => safely(async () => (await deps.organize(args.order), "Done.")),
		}),
		defineTool({
			name: "edit_bot_profile",
			description:
				"Change a managed bot's name or purpose line. Its instructions change with replace_instructions, its model with set_bot_model.",
			deferred: true,
			parameters: obj({ botId: str(), name: opt(str()), purpose: opt(str()) }),
			execute: (args) =>
				safely(async () => (await deps.editProfile(args.botId, { name: args.name, purpose: args.purpose }), "Done.")),
		}),
		defineTool({
			name: "replace_instructions",
			description: "Replace a managed bot's instructions. Pass the instructionsVersion you read; the owner approves.",
			deferred: true,
			parameters: obj({ botId: str(), instructions: str(), readVersion: num() }),
			execute: (args) => gated(() => deps.proposeInstructions(args.botId, args.instructions, args.readVersion)),
		}),
		defineTool({
			name: "set_bot_model",
			description: "Change a managed bot's model (provider/modelId); the owner approves.",
			deferred: true,
			parameters: obj({ botId: str(), model: str() }),
			execute: (args) => gated(() => deps.proposeModel(args.botId, args.model)),
		}),
		defineTool({
			name: "schedule_routine",
			description: "Schedule a routine for a managed bot (five-field cron, time zone).",
			deferred: true,
			parameters: obj({ botId: str(), name: str(), prompt: str(), cron: str(), timeZone: str() }),
			execute: (args) => safely(() => deps.scheduleRoutine(args.botId, args)),
		}),
		defineTool({
			name: "archive_bot",
			description:
				"Archive a managed bot you no longer need (it leaves the sidebar for the archive, where the owner can restore it), or restore one with archived false.",
			deferred: true,
			parameters: obj({ botId: str(), archived: opt(bool()) }),
			execute: (args) =>
				safely(async () => {
					await deps.archiveBot(args.botId, args.archived ?? true);
					return args.archived === false ? "Restored." : "Archived. The owner can restore it from the archive.";
				}),
		}),
	];
}
