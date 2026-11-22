// A bot changing its own settings from chat (update_bot): it reads them with no fields, may narrow its powers (computer
// access off, approvals to "ask"), and may change its name, purpose, instructions, model and thinking unless outside
// text is in the run. Widening a power is the owner's, in the bot's settings. Copied from the Worker's
// tools/settings-tool.ts (updateBot, updateBotTool, WidensPowers, OutsideText); its edge changed to the async store and
// the async model check.
import { defineTool } from "@knightcode/durable";
import { bool, lit, obj, opt, str, union } from "@knightcode/schema";
import type { BotSettings, SettingsStore } from "./settings.ts";

export class WidensPowers extends Error {
	constructor(field: string) {
		super(`Changing ${field} from chat could give the bot more power; the owner changes it in the bot's settings.`);
		this.name = "WidensPowers";
	}
}

export class OutsideText extends Error {
	constructor() {
		super(
			"Text from outside (a web page, an email, another bot) is in this run, so settings are not changed now; ask the owner.",
		);
		this.name = "OutsideText";
	}
}

export type UpdateBotInput = Partial<
	Pick<BotSettings, "name" | "purpose" | "instructions" | "computerAccess" | "approvals" | "thinking">
> & {
	appIds?: string[];
	/** "provider/modelId", one of the owner's own models. */
	model?: string;
};

export interface UpdateRules {
	/** True while outside text started or entered the current run. */
	outside?: boolean;
	/** Whether `provider/modelId` is one of the owner's models, and the thinking levels it supports. */
	model?: (provider: string, modelId: string) => Promise<{ thinking: string[] } | undefined>;
}

/** Applies a chat-side change: reads without fields, patches the rest, narrows powers, refuses widening. */
export async function updateBotFromChat(
	store: SettingsStore,
	input: UpdateBotInput,
	rules: UpdateRules = {},
): Promise<BotSettings> {
	const current = await store.read();
	const next = { ...current };
	if (input.appIds !== undefined) throw new WidensPowers("connected apps");
	if (input.computerAccess !== undefined) {
		if (input.computerAccess && !current.computerAccess) throw new WidensPowers("computer access");
		next.computerAccess = input.computerAccess;
	}
	if (input.approvals !== undefined) {
		// Only to "ask", the strictest mode, from chat.
		if (input.approvals !== "ask" && input.approvals !== current.approvals) throw new WidensPowers("approvals");
		next.approvals = input.approvals;
	}
	const changesMore =
		input.name !== undefined ||
		input.purpose !== undefined ||
		input.instructions !== undefined ||
		input.model !== undefined ||
		input.thinking !== undefined;
	if (changesMore && rules.outside) throw new OutsideText();
	if (input.name !== undefined) {
		const name = input.name.trim();
		if (!name) throw new Error("A bot needs a name.");
		next.name = name.slice(0, 60);
	}
	if (input.purpose !== undefined) next.purpose = input.purpose.trim().slice(0, 200);
	if (input.instructions !== undefined && input.instructions !== current.instructions) {
		next.instructions = input.instructions.slice(0, 20_000);
		next.instructionsVersion = current.instructionsVersion + 1;
	}
	if (input.model !== undefined) {
		const [provider, ...rest] = input.model.split("/");
		const modelId = rest.join("/");
		const known = provider && modelId ? await rules.model?.(provider, modelId) : undefined;
		if (!known) throw new Error(`${input.model} is not one of your models.`);
		next.model = { provider: provider!, modelId };
	}
	if (input.thinking !== undefined) {
		const ref = next.model;
		const supported = ref ? (await rules.model?.(ref.provider, ref.modelId))?.thinking : undefined;
		if (supported && !supported.includes(input.thinking))
			throw new Error(`This model's thinking levels are ${supported.join(", ")}.`);
		next.thinking = input.thinking;
	}
	if (JSON.stringify(next) === JSON.stringify(current)) return current;
	// A change from the bot itself is no longer the manager's.
	delete next.updatedBy;
	await store.write(next);
	return next;
}

/** update_bot: `update` applies the change and does what follows it (the model, the tools, the name's address). */
export function updateBotTool(update: (input: UpdateBotInput) => Promise<BotSettings>) {
	return defineTool({
		name: "update_bot",
		description: "Read (no fields) or change your settings. Powers (computer access, approvals) can only go down here.",
		parameters: obj({
			name: opt(str()),
			purpose: opt(str()),
			instructions: opt(str()),
			model: opt(str()),
			thinking: opt(str()),
			computerAccess: opt(bool()),
			approvals: opt(union([lit("never"), lit("auto"), lit("ask"), lit("default")])),
		}),
		execute: async (args) => {
			try {
				return { output: [{ type: "text" as const, text: JSON.stringify(await update(args)) }] };
			} catch (error) {
				return {
					output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
					isError: true,
				};
			}
		},
	});
}
