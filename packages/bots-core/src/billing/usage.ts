// The usage page's data (spec section 16): runs, tokens and model cost per bot, per routine and per model, from the
// providers' usage reports, even when the owner pays the provider directly. Copied from the Worker's billing/usage.ts
// and the user object's usageRows; their edge changed from SQLite to the account's Postgres scope.
import type { UsageRow } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";

export interface UsageDelta {
	botId: string;
	routineId?: string;
	model: string;
	input: number;
	output: number;
	/** Dollars, as the provider catalog prices it. */
	cost: number;
}

/** Records one run's spend, a row per model. Runs in the account's scope. */
export async function recordUsage(sql: Sql, accountId: string, deltas: UsageDelta[], now = Date.now()): Promise<void> {
	for (const delta of deltas)
		await sql.query(
			"INSERT INTO usage (account_id, bot_id, routine_id, model, input, output, cost, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
			[accountId, delta.botId, delta.routineId ?? null, delta.model, delta.input, delta.output, delta.cost, now],
		);
}

export type UsageTotal = { key: string; runs: number; input: number; output: number; cost: number };

/** Totals since `since`, grouped by bot, by routine (routine runs only) and by model. */
export async function usageSummary(
	sql: Sql,
	since = 0,
): Promise<{ byBot: UsageTotal[]; byRoutine: UsageTotal[]; byModel: UsageTotal[] }> {
	const group = async (column: "bot_id" | "routine_id" | "model") =>
		(
			await sql.query<{ key: string; runs: string; input: string; output: string; cost: number }>(
				`SELECT ${column} AS key, COUNT(*) AS runs, SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost FROM usage WHERE at >= $1 AND ${column} IS NOT NULL GROUP BY ${column} ORDER BY cost DESC`,
				[since],
			)
		).rows.map((row) => ({
			key: row.key,
			runs: Number(row.runs),
			input: Number(row.input),
			output: Number(row.output),
			cost: row.cost,
		}));
	return { byBot: await group("bot_id"), byRoutine: await group("routine_id"), byModel: await group("model") };
}

/** The usage page's rows: per bot, routine, model and day (UTC), newest day first. */
export async function usageRows(sql: Sql, from?: number, to?: number): Promise<UsageRow[]> {
	const { rows } = await sql.query<{
		bot_id: string;
		routine_id: string | null;
		model: string;
		runs: string;
		input: string;
		output: string;
		cost: number;
		day: string;
	}>(
		`SELECT bot_id, routine_id, model, COUNT(*) AS runs, SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost,
		        to_char(to_timestamp(at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
		 FROM usage WHERE at >= $1 AND at <= $2 GROUP BY bot_id, routine_id, model, day ORDER BY day DESC`,
		[from ?? 0, to ?? Number.MAX_SAFE_INTEGER],
	);
	return rows.map((row) => {
		const [provider, ...rest] = row.model.split("/");
		return {
			botId: row.bot_id,
			...(row.routine_id ? { routineId: row.routine_id } : {}),
			model: { provider: provider ?? "", modelId: rest.join("/") },
			runs: Number(row.runs),
			inputTokens: Number(row.input),
			outputTokens: Number(row.output),
			costUsd: row.cost,
			day: row.day,
		};
	});
}

type Reported = {
	provider?: string;
	model?: string;
	usage?: { input?: number; output?: number; cost?: { total?: number } };
};

/** One run's spend per model, from its assistant messages' provider usage reports. */
export function usageByModel(messages: Reported[]): { model: string; input: number; output: number; cost: number }[] {
	const totals = new Map<string, { model: string; input: number; output: number; cost: number }>();
	for (const message of messages) {
		if (!message.usage || !message.model) continue;
		const model = `${message.provider ?? "unknown"}/${message.model}`;
		const total = totals.get(model) ?? { model, input: 0, output: 0, cost: 0 };
		total.input += message.usage.input ?? 0;
		total.output += message.usage.output ?? 0;
		total.cost += message.usage.cost?.total ?? 0;
		totals.set(model, total);
	}
	return [...totals.values()];
}

/**
 * A run's spend as the owner pays it: a provider reached through a subscription sign-in (`plans`, its provider ids)
 * bills no tokens, so its cost is nothing; the tokens still count.
 */
export function planCovered<T extends { model: string; cost: number }>(deltas: T[], plans: ReadonlySet<string>): T[] {
	return deltas.map((delta) => (plans.has(delta.model.split("/")[0] ?? "") ? { ...delta, cost: 0 } : delta));
}
