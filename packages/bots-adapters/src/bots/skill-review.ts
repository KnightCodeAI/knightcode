// Skills proposed from a bot's own work, on Node: at the end of each run of a bot whose owner turned "Suggest skills" on,
// its tool steps are counted and logged (bot_meta); once REVIEW_STEPS have gathered since the last review and no
// proposal is waiting, one call on the bot's own model reviews the chat and steps since then against its skills, and a
// proposal is posted as a skill card with why. The review claims the steps in one transaction, so two processes ending
// runs at once never review the same work twice.
import { meta, SettingsStore, setMeta } from "@knightcode/bots-core/bots";
import {
	parseReview,
	REVIEW_STEPS,
	reviewPrompt,
	type ReviewSkill,
	SkillLibrary,
	STEP_LOG_MAX,
} from "@knightcode/bots-core/skills";
import { addCard, hostEntry, viewOfFrames } from "@knightcode/bots-core/threads";
import { framesSince } from "@knightcode/bots-db";
import type pg from "pg";
import { cardsChanged } from "./actions.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";

const COUNT = "skill_review_steps";
const LOG = "skill_review_log";
const SINCE = "skill_review_since";
const OPEN = "skill_review_card";

/**
 * Notes a finished run's steps and, when enough have gathered, reviews them. Returns the proposal card's entry id when
 * one was posted.
 */
export async function reviewSkills(
	config: BotMemoryConfig & { pool: pg.Pool },
	accountId: string,
	botId: string,
	steps: readonly string[],
	now = Date.now(),
): Promise<string | undefined> {
	if (steps.length === 0) return undefined;
	const claimed = await config.database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		if (!settings.suggestSkills) return undefined;
		// Serialised per bot: the counter row is read and written under the bot's lock.
		await sql.query("SELECT 1 FROM bots WHERE id = $1 FOR UPDATE", [botId]);
		const log = `${(await meta(sql, botId, LOG)) ?? ""}${steps.join("\n")}\n`.slice(-STEP_LOG_MAX);
		const count = Number((await meta(sql, botId, COUNT)) || 0) + steps.length;
		// One proposal waits at a time: the steps keep gathering until it is answered.
		const open = await meta(sql, botId, OPEN);
		const waiting = open ? await hostEntry(sql, botId, open) : undefined;
		const pending = waiting?.kind === "card" && waiting.card.type === "skill-draft" && waiting.card.state === "draft";
		if (count < REVIEW_STEPS || pending) {
			await setMeta(sql, accountId, botId, LOG, log);
			await setMeta(sql, accountId, botId, COUNT, String(count));
			return undefined;
		}
		const since = Number((await meta(sql, botId, SINCE)) || 0);
		await setMeta(sql, accountId, botId, LOG, "");
		await setMeta(sql, accountId, botId, COUNT, "0");
		await setMeta(sql, accountId, botId, SINCE, String(now));
		const skills: ReviewSkill[] = (await new SkillLibrary(sql, accountId).list({ botId })).map((skill) => ({
			id: skill.id,
			name: skill.name,
			description: skill.description,
			content: skill.content,
			own: skill.scope === "bot" && skill.botId === botId,
		}));
		return { name: settings.name, log, since, skills };
	});
	if (!claimed) return undefined;
	const helper = await helperOf(config, accountId, botId);
	if (!helper) return undefined;
	const view = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined));
	const messages = view.entries.flatMap((entry) =>
		entry.kind === "message" && entry.createdAt > claimed.since && !entry.streaming
			? [{ role: entry.role, text: entry.text }]
			: [],
	);
	const { system, user } = reviewPrompt({
		botName: claimed.name,
		messages,
		steps: claimed.log.split("\n").filter(Boolean),
		skills: claimed.skills,
	});
	const proposal = parseReview(await helper(system, user), claimed.skills);
	if (!proposal) return undefined;
	const target = proposal.skillId ? claimed.skills.find((skill) => skill.id === proposal.skillId) : undefined;
	const entry = await config.database.account(accountId, async (sql) => {
		const card = await addCard(sql, accountId, botId, {
			type: "skill-draft",
			draft: { name: proposal.name, description: proposal.description, content: proposal.content },
			state: "draft",
			proposed: { why: proposal.why, ...(target ? { updates: target.id, updatesName: target.name } : {}) },
		});
		await setMeta(sql, accountId, botId, OPEN, card.id);
		return card.id;
	});
	await cardsChanged(config.pool, botId);
	return entry;
}
