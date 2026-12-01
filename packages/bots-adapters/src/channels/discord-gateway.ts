// Discord's gateway is one WebSocket per app: of all the API processes, the one holding a Postgres advisory lock keeps
// it open, so each message is heard once. A process that loses its database connection drops the gateway and lets
// another take over; the others try for the lock every half minute.
import { type ChatAppRouting, chatAppMessages } from "@knightcode/bots-core/channels";
import type pg from "pg";
import type { Discord } from "../providers/messaging/discord/index.ts";

/** The advisory lock's key: "DISCORD" in ASCII. */
const LOCK = 0x444953434f5244;
const RETRY_MS = 30_000;

/** Holds the gateway while this process has the lock; the returned function lets go. */
export function holdDiscordGateway(
	pool: pg.Pool,
	discord: Pick<Discord, "listen">,
	routing: ChatAppRouting,
): () => void {
	let stopped = false;
	let client: pg.PoolClient | undefined;
	let stopListening: (() => void) | undefined;
	let timer: NodeJS.Timeout | undefined;
	const later = (ms: number) => {
		if (stopped) return;
		timer = setTimeout(() => void attempt(), ms);
		timer.unref();
	};
	const letGo = () => {
		stopListening?.();
		stopListening = undefined;
		const held = client;
		client = undefined;
		if (held)
			void held
				.query("SELECT pg_advisory_unlock($1)", [LOCK])
				.catch(() => undefined)
				.finally(() => held.release());
	};
	const attempt = async () => {
		if (stopped) return;
		try {
			const candidate = await pool.connect();
			const { rows } = await candidate.query<{ held: boolean }>("SELECT pg_try_advisory_lock($1) AS held", [LOCK]);
			if (!rows[0]?.held) {
				candidate.release();
				return later(RETRY_MS);
			}
			client = candidate;
			// The lock lives with this connection: losing it means another process may take the gateway.
			candidate.on("error", () => {
				letGo();
				later(5_000);
			});
			stopListening = discord.listen((message) => chatAppMessages(routing, [message]));
		} catch (error) {
			console.error("discord: gateway lock", error instanceof Error ? error.message : error);
			later(RETRY_MS);
		}
	};
	void attempt();
	return () => {
		stopped = true;
		clearTimeout(timer);
		letGo();
	};
}
