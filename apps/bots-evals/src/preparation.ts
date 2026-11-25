// Automatic preparation in an attempt: one heartbeat of the bot's nudges job, as the worker runs it, then a wait until
// the check it queued (if any) has ended and the chat has settled. What preparation saved is read through the routes.
import { runNudges } from "@knightcode/bots-adapters";
import type { PreparedWork } from "@knightcode/bots-protocol";
import type { Session } from "./session.ts";

/** Runs one heartbeat and waits for its check; the check's status, or undefined when nothing was due. */
export async function heartbeat(session: Session, timeoutMs = 300_000): Promise<string | undefined> {
	const { stack } = session;
	const before = (await stack.query<{ n: string }>("SELECT count(*) AS n FROM nudge_checks WHERE bot_id = $1", [stack.botId])).rows[0]!.n;
	await runNudges(stack.api.nudges, stack.accountId, stack.botId);
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const { rows } = await stack.query<{ status: string }>(
			"SELECT status FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1 OFFSET 0",
			[stack.botId],
		);
		const count = (await stack.query<{ n: string }>("SELECT count(*) AS n FROM nudge_checks WHERE bot_id = $1", [stack.botId])).rows[0]!.n;
		if (count === before) return undefined;
		if (rows[0] && rows[0].status !== "running") {
			await session.settle();
			return rows[0].status;
		}
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	return "running";
}

/** The bot's prepared work. */
export async function prepared(session: Session): Promise<PreparedWork[]> {
	const { stack } = session;
	return ((await stack.client.request("GET", `/api/bots/${stack.botId}/prepared`)).body as { items: PreparedWork[] }).items;
}
