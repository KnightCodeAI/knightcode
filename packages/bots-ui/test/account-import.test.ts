// An account export brought back: its bots from their recipes, everything ticked as the owner's own, and the owner's
// skills; a broken bot is left out, and what stays in the file is counted.
import { expect, it } from "vitest";
import { type ImportApi, importAccount, readAccountExport } from "../src/settings/account-import.ts";

const recipe = (name: string) => ({
	profile: { name, description: `${name}'s instructions` },
	memory: [{ kind: "profile", content: "The owner lives in Pune." }],
	skills: [{ name: "Summarize", description: "When asked", content: "Keep it short." }],
	routines: [{ name: "Digest", slug: "digest", description: "daily", content: "Digest the day." }],
	plugins: [],
});

const exported = JSON.stringify({
	exportedAt: "2026-11-25T00:00:00.000Z",
	chats: [{ botId: "a", name: "Ada", messages: [] }],
	notes: [],
	recipes: [recipe("Ada"), { profile: "broken" }, recipe("Bo")],
	pages: [{}, {}],
	files: [],
	skills: [{ name: "Owner skill", description: "Mine", content: "Steps." }, { name: 3 }],
});

it("reads the bots and skills an export holds, leaving out what does not read", () => {
	const data = readAccountExport(exported);
	expect(data.recipes.map((item) => item.profile.name)).toEqual(["Ada", "Bo"]);
	expect(data.skills.map((skill) => skill.name)).toEqual(["Owner skill"]);
	expect(data.leftBehind).toEqual({ chats: 1, files: 0, pages: 2 });
	expect(() => readAccountExport("not json")).toThrow(/not JSON/);
	expect(() => readAccountExport("{}")).toThrow(/no bots/);
});

it("creates each bot with all of its parts as the owner's own, and says which could not come back", async () => {
	const imported: Parameters<ImportApi["importRecipe"]>[0][] = [];
	const skills: string[] = [];
	const api: ImportApi = {
		importRecipe: async (request) => {
			if (request.recipe.profile.name === "Bo") throw new Error("limit");
			imported.push(request);
		},
		createSkill: async (skill) => void skills.push(skill.name),
	};
	const done = await importAccount(api, readAccountExport(exported));
	expect(done).toEqual({ bots: 1, skills: 1, failed: ["Bo"] });
	expect(imported[0]).toMatchObject({
		origin: "self",
		memory: [0],
		skills: [0],
		routines: [0],
		sharedMemory: [],
		runSetup: false,
	});
	expect(skills).toEqual(["Owner skill"]);
});
