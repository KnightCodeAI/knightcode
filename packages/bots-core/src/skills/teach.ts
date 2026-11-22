// Teach a task by showing it (spec section 18): the owner demonstrates a result on the bot's control screen while the
// bot watches. Each step is recorded as the input event, a screenshot and the page's element snapshot. Protected input
// (passwords) is never recorded: such events are dropped before anything is stored. Stopping drafts a skill with the
// bot's model; the recording is deleted once that draft is saved or discarded. Copied from the Worker's skills/teach.ts
// and the draft half of save-as-skill.ts; its edge changed from the object's SQLite to `Sql` in the account's scope.
import type { Sql } from "@knightcode/bots-ports";
import type { SkillDraft } from "@knightcode/bots-protocol";
import type { Helper } from "../memory/recall.ts";
import { SkillError } from "./library.ts";

/** One input event the owner made while teaching. */
export type TeachEvent =
	| { kind: "click"; x: number; y: number; target?: string }
	| { kind: "type"; text: string; target?: string }
	| { kind: "key"; keys: string[] }
	| { kind: "navigate"; url: string }
	| { kind: "scroll"; dy: number }
	/** Typed through Protected input: never recorded. */
	| { kind: "protected-input"; target?: string };

interface TeachStep {
	index: number;
	event: TeachEvent;
	/** PNG, base64; kept only until the draft is saved or discarded. */
	screenshot?: string;
	snapshot?: string;
	at: number;
}

const MAX_STEPS = 300;

/** One bot's teaching sessions. Runs in the account's scope. */
export class Teaching {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	/** Starts recording a demonstration of `goal`; a session still recording is dropped (one at a time per bot). */
	async start(goal: string): Promise<{ sessionId: string }> {
		if (!goal.trim()) throw new SkillError("Say what result you will show.");
		const sessionId = `teach_${crypto.randomUUID()}`;
		await this.#sql.query("DELETE FROM teach_sessions WHERE bot_id = $1 AND NOT stopped", [this.#botId]);
		await this.#sql.query(
			"INSERT INTO teach_sessions (id, account_id, bot_id, goal, started_at) VALUES ($1, $2, $3, $4, $5)",
			[sessionId, this.#accountId, this.#botId, goal.trim().slice(0, 500), Date.now()],
		);
		return { sessionId };
	}

	/** The session still recording, if any: the control screen records into it. */
	async recording(): Promise<string | undefined> {
		const { rows } = await this.#sql.query<{ id: string }>(
			"SELECT id FROM teach_sessions WHERE bot_id = $1 AND NOT stopped",
			[this.#botId],
		);
		return rows[0]?.id;
	}

	/** Records one step; false when it was not kept. Protected input is dropped here and never stored. */
	async recordStep(sessionId: string, event: TeachEvent, screenshot?: string, snapshot?: string): Promise<boolean> {
		if ((await this.#session(sessionId)).stopped) throw new SkillError("This teaching session has stopped.");
		if (event.kind === "protected-input") return false;
		const { rows } = await this.#sql.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM teach_steps WHERE session_id = $1",
			[sessionId],
		);
		const count = rows[0]!.n;
		if (count >= MAX_STEPS) return false;
		await this.#sql.query(
			"INSERT INTO teach_steps (session_id, idx, account_id, event, screenshot, snapshot, at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
			[
				sessionId,
				count,
				this.#accountId,
				JSON.stringify(event),
				screenshot ?? null,
				snapshot?.slice(0, 20_000) ?? null,
				Date.now(),
			],
		);
		return true;
	}

	async #steps(sessionId: string): Promise<TeachStep[]> {
		const { rows } = await this.#sql.query<{
			idx: number;
			event: TeachEvent;
			screenshot: string | null;
			snapshot: string | null;
			at: string;
		}>("SELECT idx, event, screenshot, snapshot, at FROM teach_steps WHERE session_id = $1 ORDER BY idx", [sessionId]);
		return rows.map((row) => ({
			index: row.idx,
			event: row.event,
			...(row.screenshot ? { screenshot: row.screenshot } : {}),
			...(row.snapshot ? { snapshot: row.snapshot } : {}),
			at: Number(row.at),
		}));
	}

	/** Text typed on the screen since the last step, which stopping records as the last step. */
	async setTyping(sessionId: string, text: string): Promise<void> {
		await this.#sql.query("UPDATE teach_sessions SET typing = $1 WHERE id = $2", [text.slice(0, 2_000), sessionId]);
	}

	/** Stops recording; the goal and steps a draft is written from. The recording stays until save or discard. */
	async stop(sessionId: string): Promise<{ goal: string; steps: TeachStep[] }> {
		const session = await this.#session(sessionId);
		if (session.typing) await this.recordStep(sessionId, { kind: "type", text: session.typing });
		await this.#sql.query("UPDATE teach_sessions SET stopped = true, typing = '' WHERE id = $1", [sessionId]);
		return { goal: session.goal, steps: await this.#steps(sessionId) };
	}

	/** Deletes the recording when the owner cancels it. */
	async discard(sessionId: string): Promise<void> {
		await this.#sql.query("DELETE FROM teach_sessions WHERE id = $1 AND bot_id = $2", [sessionId, this.#botId]);
	}

	/** Deletes the stopped recordings: their drafts were saved or discarded. */
	async forgetDrafted(): Promise<void> {
		await this.#sql.query("DELETE FROM teach_sessions WHERE bot_id = $1 AND stopped", [this.#botId]);
	}

	async #session(sessionId: string): Promise<{ goal: string; stopped: boolean; typing: string }> {
		const { rows } = await this.#sql.query<{ goal: string; stopped: boolean; typing: string }>(
			"SELECT goal, stopped, typing FROM teach_sessions WHERE id = $1 AND bot_id = $2",
			[sessionId, this.#botId],
		);
		if (!rows[0]) throw new SkillError("no such teaching session");
		return rows[0];
	}
}

/** The skill a model drafts from a demonstration, on the bot's own model (`helper`). */
export async function draftFromDemonstration(
	demonstration: { goal: string; steps: TeachStep[] },
	helper: Helper,
): Promise<SkillDraft> {
	const reply = await helper(
		`The owner demonstrated a task so you can do it yourself later. Write a skill from the steps: the general steps, ` +
			`when to use it, what to check, and when to ask first. ${DRAFT_FORMAT}`,
		`Result shown: ${demonstration.goal}\n\nSteps:\n${demonstration.steps.map(describeStep).join("\n")}`,
	);
	return parseDraft(reply, demonstration.goal.slice(0, 80));
}

const DRAFT_FORMAT =
	'Reply with JSON only: {"name": "short name", "description": "when to use it, one line", "content": "the steps, ' +
	'numbered, then what to check and when to ask the owner first"}.';

/** A step as the drafting model reads it: the event and the page around it, never a screenshot's pixels. */
function describeStep(step: TeachStep): string {
	const event = step.event;
	const what =
		event.kind === "click"
			? `click${event.target ? ` "${event.target}"` : ` at ${event.x},${event.y}`}`
			: event.kind === "type"
				? `type "${event.text}"${event.target ? ` into "${event.target}"` : ""}`
				: event.kind === "key"
					? `press ${event.keys.join("+")}`
					: event.kind === "navigate"
						? `open ${event.url}`
						: event.kind === "scroll"
							? `scroll ${event.dy > 0 ? "down" : "up"}`
							: "protected input";
	const page = step.snapshot ? `\n   page: ${step.snapshot.split("\n").slice(0, 15).join(" | ").slice(0, 600)}` : "";
	return `${step.index + 1}. ${what}${page}`;
}

/** The draft in a model's JSON reply (the model's words: checked here), or a plain draft of the whole reply. */
function parseDraft(reply: string, fallbackName: string): SkillDraft {
	try {
		const value = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)) as Partial<SkillDraft>;
		if (typeof value.content === "string" && value.content.trim())
			return {
				name: typeof value.name === "string" && value.name.trim() ? value.name.trim().slice(0, 80) : fallbackName,
				description: typeof value.description === "string" ? value.description.replace(/\s+/g, " ").slice(0, 300) : "",
				content: value.content.trim(),
			};
	} catch {
		// Not JSON: the text is the steps.
	}
	return { name: fallbackName, description: "", content: reply.trim() };
}
