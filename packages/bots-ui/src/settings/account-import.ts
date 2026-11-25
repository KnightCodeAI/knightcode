// Import an account export (Rakazo's account import, lighter): the export file is read on this device, then each bot in
// it is created again from its recipe (instructions, notes, its own skills, routines paused) as the owner's own, and
// the owner's skills are added. Chats, files and pages stay in the export file, which the result says.
import { parseRecipe, type Recipe, type SkillFileUpload } from "@knightcode/bots-protocol";

/** What an export holds that can come back. */
export interface AccountExport {
	recipes: Recipe[];
	skills: { name: string; description: string; content: string; files?: SkillFileUpload[] }[];
	/** Kept in the file only: how many chats, files and pages it holds. */
	leftBehind: { chats: number; files: number; pages: number };
}

/** The parts of the API an import uses. */
export interface ImportApi {
	importRecipe(request: {
		recipe: Recipe;
		origin: "self";
		memory: number[];
		sharedMemory: number[];
		skills: number[];
		routines: number[];
		plugins: number[];
		runSetup: boolean;
	}): Promise<unknown>;
	createSkill(request: AccountExport["skills"][number]): Promise<unknown>;
}

const indexes = (items: readonly unknown[]) => items.map((_, index) => index);

/** An account export's text; throws, saying so, when it is not one. A bot whose recipe does not read is left out. */
export function readAccountExport(text: string): AccountExport {
	let data: { recipes?: unknown; skills?: unknown; chats?: unknown; files?: unknown; pages?: unknown };
	try {
		data = JSON.parse(text) as typeof data;
	} catch {
		throw new Error("That is not a KnightCode Bots export: it is not JSON.");
	}
	if (!data || typeof data !== "object" || !Array.isArray(data.recipes))
		throw new Error("That is not a KnightCode Bots export: it has no bots in it.");
	const recipes: Recipe[] = [];
	for (const recipe of data.recipes) {
		try {
			recipes.push(parseRecipe(recipe));
		} catch {
			// Left out: the rest of the export still comes back.
		}
	}
	const skills = (Array.isArray(data.skills) ? data.skills : []).filter(
		(skill): skill is AccountExport["skills"][number] =>
			typeof skill?.name === "string" && typeof skill.content === "string" && typeof skill.description === "string",
	);
	const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
	return {
		recipes,
		skills,
		leftBehind: { chats: count(data.chats), files: count(data.files), pages: count(data.pages) },
	};
}

/** Creates each bot and skill; how many came back, and the names of any that could not. */
export async function importAccount(
	api: ImportApi,
	data: AccountExport,
): Promise<{ bots: number; skills: number; failed: string[] }> {
	const failed: string[] = [];
	let bots = 0;
	for (const recipe of data.recipes) {
		try {
			await api.importRecipe({
				recipe,
				origin: "self",
				memory: indexes(recipe.memory),
				sharedMemory: [],
				skills: indexes(recipe.skills),
				routines: indexes(recipe.routines),
				plugins: indexes(recipe.plugins),
				runSetup: false,
			});
			bots++;
		} catch {
			failed.push(recipe.profile.name);
		}
	}
	let skills = 0;
	for (const skill of data.skills) {
		try {
			await api.createSkill({
				name: skill.name,
				description: skill.description,
				content: skill.content,
				...(skill.files?.length ? { files: skill.files } : {}),
			});
			skills++;
		} catch {
			// A skill of that name is already there, most often: the one here is kept.
			failed.push(skill.name);
		}
	}
	return { bots, skills, failed };
}
