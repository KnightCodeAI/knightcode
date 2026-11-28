// A team file: its bots by key, and group chats that name only those bots, at least two each, led by one of them.
import { expect, it } from "vitest";
import { isTeamFile, parseTeamFile, TEAM_FORMAT } from "../src/team.ts";

const recipe = (name: string) => ({
	profile: { name, description: "Help." },
	memory: [],
	skills: [],
	routines: [],
	plugins: [],
});
const team = (groups: unknown[]) => ({
	format: TEAM_FORMAT,
	version: 1,
	name: "Desk",
	bots: [
		{ key: "a", purpose: "writes", recipe: recipe("Ada") },
		{ key: "b", recipe: recipe("Bea") },
	],
	groups,
	extra: "dropped",
});

it("reads a team file and refuses one whose groups name bots it does not have", () => {
	const parsed = parseTeamFile(JSON.stringify(team([{ name: "Desk", members: ["a", "b"], lead: "a" }])));
	expect(parsed.bots.map((bot) => bot.recipe.profile.name)).toEqual(["Ada", "Bea"]);
	expect(parsed).not.toHaveProperty("extra");
	expect(() => parseTeamFile(team([{ name: "Desk", members: ["a", "c"], lead: "a" }]))).toThrow(/names "c"/);
	expect(() => parseTeamFile(team([{ name: "Desk", members: ["a", "b"], lead: "c" }]))).toThrow(/lead/);
	expect(() => parseTeamFile(team([{ name: "Desk", members: ["a", "a"], lead: "a" }]))).toThrow(/twice/);
	expect(() =>
		parseTeamFile({
			...team([]),
			bots: [
				{ key: "a", recipe: recipe("Ada") },
				{ key: "a", recipe: recipe("Bea") },
			],
		}),
	).toThrow(/share the key/);
	expect(() => parseTeamFile({ ...team([]), version: 2 })).toThrow(/newer/);
	expect(isTeamFile(recipe("Ada"))).toBe(false);
	expect(() => parseTeamFile(recipe("Ada"))).toThrow(/format/);
});
