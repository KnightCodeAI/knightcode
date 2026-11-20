// What a client's frame for a bot does, from either socket: a message (with its reply context) goes to the bot's run,
// steering it while it works; Stop ends the run; a card's answer arrives with cards in phase 3b. Each is committed
// first and the bot woken where this process is, or told on its work topic (`wakeRun`). Copied from the Worker's
// BotObject.submit and stop, the parts the first working slice holds; recall, cards, attachments and provenance arrive
// with their topics.
import { type BotRunner, wakeRun } from "@knightcode/bots-adapters";
import type { Principal } from "@knightcode/bots-core/auth";
import { ownedBot } from "@knightcode/bots-core/bots";
import { viewOfFrames, withReplyContext } from "@knightcode/bots-core/threads";
import { framesSince } from "@knightcode/bots-db";
import type { Database } from "@knightcode/bots-ports";
import type { Bot, ClientFrame } from "@knightcode/bots-protocol";
import type pg from "pg";

/** What a bot's frames need. */
export interface BotWork {
	pool: pg.Pool;
	database: Database;
	runner: BotRunner;
}

/** Handles one frame for `botId` from the account `principal` acts for. Throws `BotError` for a bot it does not own. */
export async function botFrame(
	work: BotWork,
	principal: Pick<Principal, "accountId">,
	botId: string,
	frame: Extract<ClientFrame, { botId: string }>,
): Promise<void> {
	const { accountId } = principal;
	await work.database.account(accountId, (sql) => ownedBot(sql, botId));
	if (frame.type === "submit") {
		// What the person answered travels with the message, so the model reads it and the transcript shows it.
		const replied = frame.replyTo
			? viewOfFrames(await framesSince(work.pool, accountId, botId, undefined)).entries.find((entry) => entry.id === frame.replyTo)
			: undefined;
		const content = withReplyContext(frame.text, {
			...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
			...(frame.quote !== undefined ? { quote: frame.quote } : {}),
			...(replied?.kind === "message" ? { replyText: replied.text } : {}),
		});
		await wakeRun(work.pool, work.runner, accountId, botId, { requestId: frame.requestId, content });
	} else if (frame.type === "stop") await wakeRun(work.pool, work.runner, accountId, botId, { kind: "stop", requestId: crypto.randomUUID() });
	else if (frame.type === "answer") throw new Error("cards arrive with their topic in phase 3b");
}

/** Tells the bot's run its model changed: the run uses it from its next request. */
export async function botModelChanged(work: BotWork, accountId: string, botId: string, model: Bot["model"]): Promise<void> {
	await wakeRun(work.pool, work.runner, accountId, botId, {
		kind: "configure",
		requestId: crypto.randomUUID(),
		change: { model: { provider: model.provider, modelId: model.modelId }, ...(model.thinking ? { thinkingLevel: model.thinking as never } : {}) },
	});
}
