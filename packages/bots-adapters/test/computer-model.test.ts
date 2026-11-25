// The model for using the computer on a real Postgres (skipped without BOTS_TEST_DATABASE_URL): a response calling a
// screen tool moves the run to it, one that does not moves it back, and a run that ended on it is put back.
import { writeDoc } from "@knightcode/bots-core/account";
import { scopedDatabase } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import type { Database } from "@knightcode/bots-ports";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPUTER_MODEL, followComputerUse, returnFromComputer } from "../src/bots/computer-model.ts";
import type { RunningBot } from "../src/runs/runner.ts";

const ACCOUNT = "acct-computer-model";
const OWN = { provider: "openai", modelId: "text-model" };
const SEEING = { provider: "anthropic", modelId: "seeing-model" };

describe.skipIf(!testServerUrl)("computer model", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let db: Database;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		for (const bot of ["cm1", "cm2", "cm3"])
			await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, 'Bot', '', 0)", [
				bot,
				ACCOUNT,
			]);
		await owner.end();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		db = scopedDatabase(pool);
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await database?.drop();
	});

	/** A bot whose conversation is on `model`, recording each change it is given. */
	function botOn(botId: string, model: { provider: string; modelId: string }, thinkingLevel = "low") {
		const agent = { model, thinkingLevel };
		const changes: unknown[] = [];
		const root = {
			agent: async () => agent,
			configure: async (change: { model?: typeof model; thinkingLevel?: string }) => {
				changes.push(change);
				if (change.model) agent.model = change.model;
				if (change.thinkingLevel) agent.thinkingLevel = change.thinkingLevel;
			},
		};
		const bot = { accountId: ACCOUNT, botId, harness: { root: async () => root } } as unknown as RunningBot;
		return { bot, agent, changes };
	}
	const setModel = (model?: object) =>
		db.account(ACCOUNT, (sql) => writeDoc(sql, ACCOUNT, COMPUTER_MODEL, model ? { model } : {}));

	it("runs screen work on the computer model and goes back to where the bot was", async () => {
		await setModel({ ...SEEING, thinking: "high" });
		const { bot, agent, changes } = botOn("cm1", OWN);
		await followComputerUse(db, bot, ["web_search"]);
		expect(changes).toEqual([]);
		await followComputerUse(db, bot, ["computer_screenshot"]);
		expect(agent).toEqual({ model: SEEING, thinkingLevel: "high" });
		// Still on the screen: no change.
		await followComputerUse(db, bot, ["computer_act", "bash"]);
		expect(changes).toHaveLength(1);
		// Done with the screen: back to the bot's own model and thinking.
		await followComputerUse(db, bot, []);
		expect(agent).toEqual({ model: OWN, thinkingLevel: "low" });
		expect(changes).toHaveLength(2);
	});

	it("puts back a run that ended on the computer model, and changes nothing without one set", async () => {
		await setModel(SEEING);
		const { bot, agent } = botOn("cm2", OWN, "medium");
		await followComputerUse(db, bot, ["browser_navigate"]);
		// Without a level of its own, the computer model runs at the bot's.
		expect(agent).toEqual({ model: SEEING, thinkingLevel: "medium" });
		await returnFromComputer(db, bot);
		expect(agent.model).toEqual(OWN);
		await returnFromComputer(db, bot);
		expect(agent.model).toEqual(OWN);

		await setModel(undefined);
		const other = botOn("cm3", OWN);
		await followComputerUse(db, other.bot, ["computer_act"]);
		expect(other.changes).toEqual([]);
	});
});
