// A team file shared by link (shared_teams): read by its token, before any account is known, so in the system scope.
import type { Database } from "@knightcode/bots-ports";

/** The team shared at `token`; undefined when none is. */
export async function sharedTeam(deps: { database: Database }, token: string): Promise<unknown> {
	const { rows } = await deps.database.system("team link: read", (sql) =>
		sql.query<{ team: unknown }>("SELECT team FROM shared_teams WHERE token = $1", [token]),
	);
	return rows[0]?.team;
}
