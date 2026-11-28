// A team as one file: its bots (each a recipe, with no memory), what each is for, and the group chats they share, each
// with its lead. Bots are named inside the file by a key, so groups can name them before they exist. A team file never
// carries chats, memory, keys, models, approval modes or computers; routines arrive paused and apps are reconnected by
// whoever adds it.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { RECIPE_MAX_BYTES, RecipeSchema } from "./recipe.ts";
import { ProtocolError, parse } from "./validate.ts";

export const TEAM_FORMAT = "knightcode.team";
export const TEAM_VERSION = 1;
/** The most bots and group chats one team file holds. */
export const TEAM_MAX_BOTS = 10;
export const TEAM_MAX_GROUPS = 5;

export const TeamFileSchema = Type.Object({
	format: Type.Literal(TEAM_FORMAT),
	version: Type.Number(),
	name: Type.String({ minLength: 1, maxLength: 80 }),
	description: Type.Optional(Type.String({ maxLength: 1_000 })),
	bots: Type.Array(
		Type.Object({
			/** How the file's groups name this bot. */
			key: Type.String({ minLength: 1, maxLength: 40 }),
			/** The one line other bots read about it. */
			purpose: Type.Optional(Type.String({ maxLength: 300 })),
			recipe: RecipeSchema,
		}),
		{ minItems: 1, maxItems: TEAM_MAX_BOTS },
	),
	groups: Type.Array(
		Type.Object({
			name: Type.String({ minLength: 1, maxLength: 80 }),
			members: Type.Array(Type.String(), { minItems: 2, maxItems: TEAM_MAX_BOTS }),
			lead: Type.String(),
		}),
		{ maxItems: TEAM_MAX_GROUPS },
	),
});
export type TeamFile = Static<typeof TeamFileSchema>;

/** Whether `value` says it is a team file (whatever else is wrong with it). */
export function isTeamFile(value: unknown): boolean {
	return typeof value === "object" && value !== null && (value as { format?: unknown }).format === TEAM_FORMAT;
}

/**
 * Parses a team file from text or a parsed value: its bots' keys are unique, each group names only its bots (at least
 * two, once each) and leads with one of them. Unknown fields are dropped.
 */
export function parseTeamFile(json: unknown): TeamFile {
	const text = typeof json === "string" ? json : JSON.stringify(json);
	if (new TextEncoder().encode(text).byteLength > RECIPE_MAX_BYTES)
		throw new ProtocolError("", "the team file is larger than 25 MB");
	let value: unknown = json;
	if (typeof json === "string")
		try {
			value = JSON.parse(json);
		} catch {
			throw new ProtocolError("", "this is not JSON");
		}
	if (!isTeamFile(value)) throw new ProtocolError("/format", `a team file says "format": "${TEAM_FORMAT}"`);
	if ((value as { version?: unknown }).version !== TEAM_VERSION)
		throw new ProtocolError("/version", "this team file was made by a newer KnightCode; update, then add it again");
	const team = parse(TeamFileSchema, Value.Clean(TeamFileSchema, Value.Clone(value)));
	const keys = new Set<string>();
	for (const bot of team.bots) {
		if (keys.has(bot.key)) throw new ProtocolError("/bots", `two bots share the key "${bot.key}"`);
		keys.add(bot.key);
	}
	for (const group of team.groups) {
		const members = new Set(group.members);
		if (members.size !== group.members.length) throw new ProtocolError("/groups", `"${group.name}" names a bot twice`);
		const unknown = group.members.find((key) => !keys.has(key));
		if (unknown)
			throw new ProtocolError("/groups", `"${group.name}" names "${unknown}", which is not one of the team's bots`);
		if (!members.has(group.lead))
			throw new ProtocolError("/groups", `the lead of "${group.name}" is not one of its members`);
	}
	return team;
}
