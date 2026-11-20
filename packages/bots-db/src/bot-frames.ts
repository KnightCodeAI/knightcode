// A bot's live frames through Postgres: the process running the bot appends each delivery of its live view (a full
// view, or the ops that move it one version on) to `bot_frames` and signals the bot's topic with the version; every
// API process holding a subscribed socket reads the rows it has not sent yet. `since` catch-up reads the same rows.
import type pg from "pg";
import { publish, topics } from "./fanout.ts";
import { inAccount } from "./scope.ts";

/** One stored delivery, as the socket sends it (the frame's JSON text, `botId` already in it). */
export interface StoredFrame {
	version: number;
	kind: "view" | "ops";
	frame: string;
}

/** How many versions a bot keeps for catch-up; older ones are deleted as new ones arrive. */
export const FRAME_WINDOW = 500;

type FrameRow = { version: string; kind: "view" | "ops"; frame: string };
const toFrame = (row: FrameRow): StoredFrame => ({ version: Number(row.version), kind: row.kind, frame: row.frame });

/** The newest stored version of the bot's frames, or 0: a new live view numbers its frames after it. */
export async function latestFrameVersion(pool: pg.Pool, accountId: string, botId: string): Promise<number> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ version: string | null }>("SELECT max(version) AS version FROM bot_frames WHERE bot_id = $1", [botId]),
	);
	return Number(rows[0]?.version ?? 0);
}

/** Appends a delivery and signals it. Runs in the process that holds the bot's lease. */
export async function appendFrame(pool: pg.Pool, accountId: string, botId: string, frame: StoredFrame): Promise<void> {
	await inAccount(pool, accountId, async (db) => {
		await db.query("INSERT INTO bot_frames (account_id, bot_id, version, kind, frame) VALUES ($1, $2, $3, $4, $5)", [
			accountId,
			botId,
			frame.version,
			frame.kind,
			frame.frame,
		]);
		await db.query("DELETE FROM bot_frames WHERE bot_id = $1 AND version <= $2", [botId, frame.version - FRAME_WINDOW]);
		// NOTIFY is sent at commit, so a reader that hears it finds the row.
		await publish(db, { topic: topics.bot(botId), detail: String(frame.version) });
	});
}

/**
 * What a socket holding `since` needs to be current: the frames after `since` when they follow it without a gap, else
 * the newest full view and every frame after it. Empty when it is current or the bot has no frames.
 */
export async function framesSince(
	pool: pg.Pool,
	accountId: string,
	botId: string,
	since: number | undefined,
): Promise<StoredFrame[]> {
	return inAccount(pool, accountId, async (db) => {
		if (since !== undefined) {
			const { rows } = await db.query<FrameRow>(
				"SELECT version, kind, frame FROM bot_frames WHERE bot_id = $1 AND version > $2 ORDER BY version",
				[botId, since],
			);
			const frames = rows.map(toFrame);
			if (frames.every((frame, index) => frame.version === since + 1 + index)) return frames;
		}
		const { rows } = await db.query<FrameRow>(
			`SELECT version, kind, frame FROM bot_frames WHERE bot_id = $1
			 AND version >= (SELECT max(version) FROM bot_frames WHERE bot_id = $1 AND kind = 'view') ORDER BY version`,
			[botId],
		);
		return rows.map(toFrame);
	});
}
