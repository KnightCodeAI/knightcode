// Suggestions (spec section 20): a bot may propose work it noticed, as a card in its chat and the inbox. Off per bot
// until the user turns it on, at most a few a day per bot, never acting on its own. Accepting starts a user-started run;
// dismissing teaches the bot to suggest less of that kind. Copied from the Worker's inbox/suggestions.ts; its edge
// changed from the bot object's SQLite to `Sql` in the account's scope, each row naming its bot.
import type { Sql } from "@knightcode/bots-ports";

export const SUGGESTIONS_PER_DAY = 3;
/** Each dismissal of a kind halves how often that kind may come back, down to one a week. */
const DISMISS_FACTOR = 2;

const DAY = 86_400_000;

/** One bot's suggestions. */
export interface SuggestionScope {
	accountId: string;
	botId: string;
}

/** Whether the bot may suggest `kind` now: enabled, under the daily cap, and not too soon after dismissals of it. */
export async function maySuggest(
	sql: Sql,
	scope: SuggestionScope,
	input: { enabled: boolean; kind: string; now?: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const now = input.now ?? Date.now();
	if (!input.enabled) return { ok: false, reason: "Suggestions are off for this bot." };
	const { rows } = await sql.query<{ n: string }>(
		"SELECT COUNT(*) AS n FROM suggestions_made WHERE bot_id = $1 AND at > $2",
		[scope.botId, now - DAY],
	);
	if (Number(rows[0]!.n) >= SUGGESTIONS_PER_DAY)
		return { ok: false, reason: `At most ${SUGGESTIONS_PER_DAY} suggestions a day.` };
	const dismissed = (
		await sql.query<{ count: number; last_at: string }>(
			"SELECT count, last_at FROM suggestions_dismissed WHERE bot_id = $1 AND kind = $2",
			[scope.botId, input.kind],
		)
	).rows[0];
	if (dismissed) {
		const wait = Math.min(7 * DAY, DAY * DISMISS_FACTOR ** (dismissed.count - 1));
		if (now - Number(dismissed.last_at) < wait)
			return { ok: false, reason: "The owner dismissed this kind of suggestion recently." };
	}
	return { ok: true };
}

/** Records a suggestion the bot made; its id is the card's. */
export async function recordSuggestion(
	sql: Sql,
	scope: SuggestionScope,
	input: { kind: string; title: string; now?: number },
): Promise<string> {
	const id = `sug_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO suggestions_made (id, account_id, bot_id, kind, title, at) VALUES ($1, $2, $3, $4, $5, $6)",
		[id, scope.accountId, scope.botId, input.kind, input.title, input.now ?? Date.now()],
	);
	return id;
}

/** The kind of a suggestion the bot made, if it is the bot's. */
export async function suggestionKind(sql: Sql, botId: string, suggestionId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ kind: string }>(
		"SELECT kind FROM suggestions_made WHERE id = $1 AND bot_id = $2",
		[suggestionId, botId],
	);
	return rows[0]?.kind;
}

/** The owner dismissed a suggestion of `kind`: that kind waits longer before it comes back. */
export async function recordDismissal(sql: Sql, scope: SuggestionScope, kind: string, now = Date.now()): Promise<void> {
	await sql.query(
		`INSERT INTO suggestions_dismissed (account_id, bot_id, kind, count, last_at) VALUES ($1, $2, $3, 1, $4)
		 ON CONFLICT (bot_id, kind) DO UPDATE SET count = suggestions_dismissed.count + 1, last_at = excluded.last_at`,
		[scope.accountId, scope.botId, kind, now],
	);
}
