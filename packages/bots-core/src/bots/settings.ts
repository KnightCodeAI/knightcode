// A bot's settings, with every earlier version kept for Undo. Copied from the Worker's tools/settings-tool.ts
// (SettingsStore and BotSettings); its edge changed from the object's own SQLite to `bot_settings` and
// `bot_settings_history` rows keyed by bot. The update_bot tool that also lives there arrives with the bot's tools.
import type { Sql } from "@knightcode/bots-ports";

export interface BotSettings {
	name: string;
	purpose: string;
	instructions: string;
	instructionsVersion: number;
	computerAccess: boolean;
	approvals: "never" | "auto" | "ask" | "default";
	/** Push when the bot finishes (and when it needs input), only when it needs input, or never. */
	notify?: "finish" | "input" | "never";
	/** How the bot looks, whether chat shows the tools it used, and the apps it may use. */
	avatar?: { shape: string; color: string };
	showTools?: boolean;
	/** The apps it may use: every app the account connects is added (connectedApps), except one in `appsOff`. */
	appIds?: string[];
	/** Connected apps the owner switched off for this bot: an app connected again is not given back to it. */
	appsOff?: string[];
	/** Tools the owner turned off for this bot, by name. */
	disabledTools?: string[];
	/** The bot has a computer of its own (billed like another computer) instead of a user on the shared one. */
	privateComputer?: boolean;
	/** Automatic preparation (nudges): on unless the owner turns it off. */
	preparation?: boolean;
	/** A Chief of Staff, made from that template: its avatar wears a star. Every bot has the management tools. */
	manager?: boolean;
	/** Who made the newest change, when another bot did ("Updated by <bot>"). */
	updatedBy?: string;
	/** The owner's rules for the sites it opens and reads (see SiteRules); absent: any site. */
	sites?: { only?: string[]; never?: string[] };
	/** Usage caps on this bot alone (see CapLimits). */
	caps?: { dailyUsd?: number; monthlyUsd?: number; dailyTokens?: number; monthlyTokens?: number };
	/** It proposes skills from its recent work (see skills/review.ts). */
	suggestSkills?: boolean;
	/** After a task the owner gave, a second look checks it was finished, and the bot goes on when it was not. */
	finishCheck?: boolean;
	/** Example first tasks for its empty chat (see Bot.starters). */
	starters?: string[];
	/** The bot's model, when changed from what it was created with. */
	model?: { provider: string; modelId: string };
	thinking?: string;
}

const DEFAULTS: BotSettings = {
	name: "Bot",
	purpose: "",
	instructions: "",
	instructionsVersion: 1,
	// Every bot has its computer unless the owner turns it off.
	computerAccess: true,
	approvals: "default",
	// It prepares what the owner will need, and proposes skills from its recent work, unless the owner turns them off.
	preparation: true,
	suggestSkills: true,
	finishCheck: true,
};

/** One bot's settings, in the transaction `sql` belongs to. */
export class SettingsStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async read(): Promise<BotSettings> {
		const { rows } = await this.#sql.query<{ value: Partial<BotSettings> }>(
			"SELECT value FROM bot_settings WHERE bot_id = $1",
			[this.#botId],
		);
		return { ...DEFAULTS, ...(rows[0]?.value ?? {}) };
	}

	/** Stores `settings`, keeping the settings it replaces in the history. */
	async write(settings: BotSettings): Promise<void> {
		// The row is locked first, so two changes to one bot apply one after the other.
		await this.#sql.query("SELECT 1 FROM bot_settings WHERE bot_id = $1 FOR UPDATE", [this.#botId]);
		const previous = await this.read();
		const { rows } = await this.#sql.query<{ next: number }>(
			"SELECT coalesce(max(version), 0) + 1 AS next FROM bot_settings_history WHERE bot_id = $1",
			[this.#botId],
		);
		await this.#sql.query(
			"INSERT INTO bot_settings_history (account_id, bot_id, version, value, at) VALUES ($1, $2, $3, $4::jsonb, $5)",
			[this.#accountId, this.#botId, rows[0]!.next, JSON.stringify(previous), Date.now()],
		);
		await this.#sql.query(
			"INSERT INTO bot_settings (account_id, bot_id, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (bot_id) DO UPDATE SET value = excluded.value",
			[this.#accountId, this.#botId, JSON.stringify(settings)],
		);
	}

	/** Restores the settings before the newest change; undefined when there is nothing to undo. */
	async undo(): Promise<BotSettings | undefined> {
		await this.#sql.query("SELECT 1 FROM bot_settings WHERE bot_id = $1 FOR UPDATE", [this.#botId]);
		const { rows } = await this.#sql.query<{ version: number; value: Partial<BotSettings> }>(
			"DELETE FROM bot_settings_history WHERE bot_id = $1 AND version = (SELECT max(version) FROM bot_settings_history WHERE bot_id = $1) RETURNING version, value",
			[this.#botId],
		);
		const last = rows[0];
		if (!last) return undefined;
		const restored = { ...DEFAULTS, ...last.value };
		await this.#sql.query(
			"INSERT INTO bot_settings (account_id, bot_id, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (bot_id) DO UPDATE SET value = excluded.value",
			[this.#accountId, this.#botId, JSON.stringify(restored)],
		);
		return restored;
	}

	/** Every earlier version, oldest first, with when it was replaced, then the current one. */
	async history(): Promise<{ settings: BotSettings; at: number }[]> {
		const { rows } = await this.#sql.query<{ value: Partial<BotSettings>; at: string }>(
			"SELECT value, at FROM bot_settings_history WHERE bot_id = $1 ORDER BY version",
			[this.#botId],
		);
		return [
			...rows.map((row) => ({ settings: { ...DEFAULTS, ...row.value }, at: Number(row.at) })),
			{ settings: await this.read(), at: Date.now() },
		];
	}
}
