// Teaching a skill by showing it, from any process (spec section 18): the owner's input on the bot's control screen is
// recorded into the bot's open session, each step with a screenshot and the page; stopping drafts the skill on the
// bot's own model and posts it in the chat as a card to save or discard. Copied from the Worker's BotObject
// (startTeaching, stopTeaching, discardTeaching) and ComputerObject (#recordStep, stopRecording); the recorder's
// unfinished typing is kept in the session's row, since the screen and the stop may be in different processes.
import { draftFromDemonstration, type TeachEvent, Teaching } from "@knightcode/bots-core/skills";
import { addCard } from "@knightcode/bots-core/threads";
import { parseComputerName } from "@knightcode/bots-core/computers";
import type { SkillDraft } from "@knightcode/bots-protocol";
import { type BotActionsConfig, cardsChanged } from "./actions.ts";
import { type BotComputersConfig, computerBrowser, computerDesktop } from "./computers.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";

/** Each bot's recording still under way in this process: the latest of its queued steps, which settles after the rest. */
const recording = new Map<string, Promise<void>>();
/** How long a stop waits for steps still being recorded. */
const SETTLE_MS = 15_000;

/** Notes `work`, the newest queued recording for `botId`; a stop waits for it. */
export function noteTeachingWork(botId: string, work: Promise<void>): void {
	recording.set(botId, work);
	void work.finally(() => {
		if (recording.get(botId) === work) recording.delete(botId);
	});
}

/** Stops the bot's session and posts the skill drafted from it in the chat. */
export async function stopTeaching(
	config: BotMemoryConfig & Pick<BotActionsConfig, "pool">,
	accountId: string,
	botId: string,
	sessionId: string,
): Promise<SkillDraft> {
	const helper = await helperOf(config, accountId, botId);
	if (!helper) throw new Error("The bot has no model to draft with.");
	// The owner's last steps may still be recording (a screenshot and the page each): they are part of what was shown.
	const pending = recording.get(botId);
	if (pending) await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, SETTLE_MS))]);
	const shown = await config.database.account(accountId, (sql) => new Teaching(sql, accountId, botId).stop(sessionId));
	const draft = await draftFromDemonstration(shown, helper);
	await config.database.account(accountId, (sql) =>
		addCard(sql, accountId, botId, { type: "skill-draft", draft, state: "draft" }),
	);
	await cardsChanged(config.pool, botId);
	return draft;
}

/**
 * What the owner did on the bot's control screen, while a session records it: each step with a screenshot and the
 * page, and the text typed since the last step.
 */
export async function recordTeaching(
	computers: BotComputersConfig,
	computer: string,
	botId: string,
	events: TeachEvent[],
	typing: string,
): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const teaching = <T>(work: (session: Teaching) => Promise<T>) =>
		computers.database.account(accountId, (sql) => work(new Teaching(sql, accountId, botId)));
	const sessionId = await teaching((session) => session.recording());
	if (!sessionId) return;
	for (const event of events) {
		const shot = await computerDesktop(computers, computer, botId, { action: "screenshot", always: true });
		const page = await computerBrowser(computers, computer, botId, { action: "snapshot" });
		await teaching((session) => session.recordStep(sessionId, event, shot.image?.data, page.snapshot));
	}
	await teaching((session) => session.setTyping(sessionId, typing));
}
