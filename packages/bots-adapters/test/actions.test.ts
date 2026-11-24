// Actions and approvals on Node (node-runtime.md section 11), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL). Copied from the Worker's test/actions.test.ts, case by case, with the bot object's SQLite
// replaced by the account's Postgres scope and two answers or deliveries coming from two processes' pools, as two
// copies of the image would make them; and review-fixes.test.ts "3: overlapping deliveries of a reconcilable action
// send it once" and "5: an approved action that failed to send is delivered again" (by the backup delivery job
// instead of the object's alarm).
import {
	type ActionIntent,
	getAction,
	recordAction,
	type WriteAdapter,
	deliverWithRetries,
} from "@knightcode/bots-core/actions";
import {
	answerApproval,
	consumeApproval,
	createApproval,
	decide,
	deliverAction,
	digestOf,
	type GateContext,
	getApproval,
	inherit,
	isOutside,
	markOutside,
	modelReviewer,
	noteChecker,
	type ReviewContext,
} from "@knightcode/bots-core/approvals";
import { noteBotSaid, noteOwnerRequest, ownerWords } from "@knightcode/bots-core/bots";
import type { Grant, Rule } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { scopedDatabase } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ACCOUNT = "acct-actions";
const BOT = "b1";

describe.skipIf(!testServerUrl)("actions and approvals", () => {
	let database: TestDatabase;
	const pools: pg.Pool[] = [];
	/** Two processes' views of the one database. */
	let first: Database;
	let second: Database;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, 'Bot', '', 0)", [
			BOT,
			ACCOUNT,
		]);
		await owner.end();
		for (let i = 0; i < 2; i++) pools.push(new pg.Pool({ connectionString: database.runtimeUrl, max: 4 }));
		[first, second] = pools.map(scopedDatabase) as [Database, Database];
	}, 120_000);

	afterAll(async () => {
		for (const pool of pools) await pool.end();
		await database?.drop();
	});

	const withSql = <T>(fn: (sql: Sql) => Promise<T>, on: Database = first): Promise<T> => on.account(ACCOUNT, fn);

	/** The gate's context with `adapter` for every tool, on `on`'s pool. */
	const context = (adapter: WriteAdapter | undefined, on: Database = first): GateContext => ({
		database: on,
		accountId: ACCOUNT,
		botId: BOT,
		outside: async () => false,
		runGrant: async () => undefined,
		adapterFor: () => adapter,
		waiting: async () => undefined,
	});

	const createTestApproval = (action: ActionIntent) =>
		withSql(async (sql) => {
			const record = await recordAction(sql, ACCOUNT, BOT, action);
			return createApproval(sql, {
				accountId: ACCOUNT,
				botId: BOT,
				actionId: record.id,
				action,
				policyVersion: 1,
				ttlMs: 60_000,
			});
		});

	/** A mail adapter that takes a while, so two answers overlap while the first send is in flight. */
	const slowMail = (sent: string[]): WriteAdapter => ({
		id: "email.send",
		kind: "neither",
		send: async (action) => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			sent.push((action.intent.args as { to: string }).to);
			return { ok: true };
		},
	});

	it("runs an approved action once when two devices answer together, from two processes", async () => {
		const sent: string[] = [];
		const approval = await createTestApproval(sendEmail("a@b.c"));
		const results = await Promise.all([
			answerApproval(context(slowMail(sent), first), approval.id, "allow"),
			answerApproval(context(slowMail(sent), second), approval.id, "allow"),
		]);
		expect(results.sort()).toEqual(["ok", "used"]);
		expect(sent.filter((to) => to === "a@b.c")).toHaveLength(1);
	});

	it("rejects an approval after the action changed", async () => {
		const approval = await createTestApproval(sendEmail("a@b.c"));
		const digest = await digestOf(sendEmail("x@y.z"));
		expect(await withSql((sql) => consumeApproval(sql, approval.id, digest))).toBe("changed");
		// The original action still consumes it, once.
		expect(await withSql((sql) => consumeApproval(sql, approval.id, approval.digest))).toBe("ok");
		expect(await withSql((sql) => consumeApproval(sql, approval.id, approval.digest))).toBe("used");
	});

	it("never re-sends a 'neither' action with an unknown outcome", async () => {
		const adapter = flakyAdapter({ kind: "neither", failAfterSend: true });
		const actionId = await recordAndDeliver(adapter, sendEmail("a@b.c"));
		// The backup delivers the same action again: still no second send.
		await deliverWithRetries(first, ACCOUNT, actionId, adapter);
		expect(adapter.sends).toBe(1);
		expect(await actionState(actionId)).toBe("unknown");
	});

	it("settles a send that can never work as failed, once, instead of retrying it for ever", async () => {
		let sends = 0;
		const adapter: WriteAdapter = {
			id: "final",
			kind: "neither",
			send: async () => {
				sends++;
				return { ok: false, error: "email sending is not set up", retryable: false };
			},
		};
		const actionId = await recordAndDeliver(adapter, sendEmail("a@b.c"));
		expect(sends).toBe(1);
		expect(await actionState(actionId)).toBe("failed");
		expect(await withSql(async (sql) => (await getAction(sql, actionId))?.error)).toBe("email sending is not set up");
		// A failure that may pass is still tried again.
		const passing = { ...adapter, send: async () => ({ ok: false as const, error: "busy" }) };
		expect(await actionState(await recordAndDeliver(passing, sendEmail("x@y.z")))).toBe("pending");
	});

	it("sends an overlapping reconcilable delivery once, from two processes", async () => {
		let sent = 0;
		const adapter: WriteAdapter = {
			id: "test.reconcilable",
			kind: "reconcilable",
			send: async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				sent++;
				return { ok: true };
			},
			check: async () => (sent > 0 ? "done" : "not_done"),
		};
		const actionId = await withSql(
			async (sql) =>
				(await recordAction(sql, ACCOUNT, BOT, { tool: "test.reconcilable", title: "post", target: "x", args: {} })).id,
		);
		// The first delivery is mid-send (the action is "unknown") when the others check: they must not resend.
		await Promise.all([
			deliverAction(context(adapter, first), actionId),
			deliverAction(context(adapter, second), actionId),
			deliverAction(context(adapter, first), actionId),
		]);
		expect(sent).toBe(1);
	});

	it("delivers an approved action again after its first send failed", async () => {
		let attempts = 0;
		const adapter: WriteAdapter = {
			id: "test.flaky",
			kind: "idempotent",
			send: async () => (++attempts === 1 ? { ok: false, error: "503" } : { ok: true, confirmed: true }),
		};
		const approval = await createTestApproval({ tool: "test.flaky", title: "post", target: "x", args: { n: 1 } });
		expect(await answerApproval(context(adapter), approval.id, "allow")).toBe("ok");
		expect(attempts).toBe(1);
		// The backup delivery, from another process.
		expect(await deliverAction(context(adapter, second), approval.actionId)).toBe("confirmed");
		expect(attempts).toBe(2);
	});

	it("shows an allowed action cut off mid-send as may have run, tells the bot, and never sends it again", async () => {
		const adapter = flakyAdapter({ kind: "neither", failAfterSend: true });
		const told: { title: string; outcome?: string }[] = [];
		const withNote: GateContext = {
			...context(adapter),
			failed: async (intent, _error, outcome) =>
				void told.push({ title: intent.title, ...(outcome ? { outcome } : {}) }),
		};
		const approval = await createTestApproval({
			tool: "test.cutoff",
			title: "Post the update",
			target: "x",
			args: { n: 2 },
		});
		expect(await answerApproval(withNote, approval.id, "allow")).toBe("ok");
		expect(await withSql((sql) => getApproval(sql, approval.id))).toMatchObject({
			state: "allowed",
			outcome: "unknown",
		});
		expect(told).toEqual([{ title: "Post the update", outcome: "unknown" }]);
		// Delivered again (the backup job, a restart): nothing more is sent.
		expect(await deliverAction(withNote, approval.actionId)).toBe("unknown");
		expect(adapter.sends).toBe(1);
		// One that went through says so.
		const fine = flakyAdapter({ kind: "neither", failAfterSend: false });
		const done = await createTestApproval({ tool: "test.fine", title: "Post", target: "x", args: { n: 3 } });
		await answerApproval(context(fine), done.id, "allow");
		expect((await withSql((sql) => getApproval(sql, done.id)))?.outcome).toBe("done");
		// Still waiting: no outcome.
		const waiting = await createTestApproval({ tool: "test.fine", title: "Post", target: "x", args: { n: 4 } });
		expect((await withSql((sql) => getApproval(sql, waiting.id)))?.outcome).toBeUndefined();
	});

	it("decides by mode, lists, grant and provenance", async () => {
		const post = commentOnPr("owner/repo");
		expect(await decide({ action: post, mode: "never", allow: [], block: [rule(post)], outside: false })).toBe(
			"refuse",
		);
		expect(await decide({ action: post, mode: "never", allow: [], block: [], outside: true })).toBe("ask");
		expect(
			await decide({ action: post, mode: "never", allow: [], block: [], outside: true, grant: grantFor(post) }),
		).toBe("run");
		expect(
			await decide({ action: post, mode: "auto", allow: [], block: [], outside: false, reviewer: failingReviewer() }),
		).toBe("ask");
		// Block wins over a grant; Ask asks; an allow rule runs; a grant's daily limit holds.
		expect(
			await decide({
				action: post,
				mode: "never",
				allow: [],
				block: [rule(post)],
				outside: true,
				grant: grantFor(post),
			}),
		).toBe("refuse");
		expect(await decide({ action: post, mode: "ask", allow: [], block: [], outside: false })).toBe("ask");
		expect(await decide({ action: post, mode: "ask", allow: [rule(post)], block: [], outside: false })).toBe("run");
		const limited: Grant = { ...grantFor(post), limits: { perDay: 20 } };
		expect(
			await decide({
				action: post,
				mode: "never",
				allow: [],
				block: [],
				outside: true,
				grant: limited,
				used: { day: 20, run: 0 },
			}),
		).toBe("ask");
		// The owner types the repository as GitHub shows it; the tool records it in lower case.
		const typed: Grant = { actions: ["github.comment"], targets: ["Owner/Repo"], limits: {} };
		expect(await decide({ action: post, mode: "never", allow: [], block: [], outside: true, grant: typed })).toBe(
			"run",
		);
	});

	it("blocks and allows sites written the way the settings page saves them (a full address)", async () => {
		const visit = {
			tool: "browser.navigate",
			title: "Open the bank",
			target: "https://bank.example.com/pay?x=1",
			args: {},
		};
		const site = (value: string) => ({ id: "r", kind: "site" as const, value });
		expect(
			await decide({
				action: visit,
				mode: "never",
				allow: [],
				block: [site("https://bank.example.com")],
				outside: false,
			}),
		).toBe("refuse");
		expect(
			await decide({
				action: visit,
				mode: "ask",
				allow: [site("https://bank.example.com/")],
				block: [],
				outside: false,
			}),
		).toBe("run");
		expect(
			await decide({ action: visit, mode: "never", allow: [], block: [site("https://example.com")], outside: false }),
		).toBe("run");
	});

	it("asks the backup reviewer when the reviewer model fails, and the owner when both do", async () => {
		const post = commentOnPr("owner/repo");
		const reply = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] });
		const models = {
			getModel: (provider: string, modelId: string) => ({ provider, id: modelId }),
			completeSimple: async (model: { id: string }) =>
				model.id === "down"
					? { stopReason: "error", errorMessage: "503", content: [] }
					: reply('{"decision":"pass","reason":"The owner asked for this review."}'),
		} as never;
		const ref = (modelId: string) => ({ provider: "fake", modelId });
		const words: ReviewContext = { request: "post the review", earlier: [], bot: { name: "Bot" } };
		const ask = (reviewer: ReturnType<typeof modelReviewer>) =>
			decide({ action: post, mode: "auto", allow: [], block: [], outside: false, reviewer });
		expect(await ask(modelReviewer(models, ref("down"), words))).toBe("ask");
		expect(await ask(modelReviewer(models, ref("down"), words, ref("up")))).toBe("run");
		expect(await ask(modelReviewer(models, ref("down"), words, ref("down")))).toBe("ask");
	});

	it("keeps a note's quote only when the owner wrote it, and uses a note written after outside text once the reviewer passes it", async () => {
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, BOT, "Remember that my sister Ana lives in Porto now."));
		const verdicts: string[] = [];
		const reviewing = (decision: "pass" | "ask"): GateContext => ({
			...context(undefined),
			reviewer: async () => ({
				models: {
					getModel: (provider: string, modelId: string) => ({ provider, id: modelId }),
					completeSimple: async (_model: unknown, request: { messages: { content: string }[] }) => {
						verdicts.push(request.messages[0]!.content);
						return { stopReason: "stop", content: [{ type: "text", text: `{"decision":"${decision}"}` }] };
					},
				} as never,
				model: { provider: "fake", modelId: "m" },
			}),
		});
		const note = { name: "sister", description: "where Ana lives", body: "Ana, the owner's sister, lives in Porto." };
		// No outside text: used at once, with the quote the owner wrote.
		expect(await noteChecker(context(undefined))({ ...note, quote: "my sister Ana lives in Porto" }, false)).toEqual({
			quote: "my sister Ana lives in Porto",
			pending: false,
		});
		expect(await noteChecker(context(undefined))({ ...note, quote: "Ana lives in Lisbon with me" }, false)).toEqual({
			pending: false,
		});
		// After outside text: the reviewer decides, seeing the quote; without one, the note waits as before.
		expect(await noteChecker(reviewing("pass"))({ ...note, quote: "my sister Ana lives in Porto" }, true)).toEqual({
			quote: "my sister Ana lives in Porto",
			pending: false,
		});
		expect(verdicts.at(-1)).toContain("<owner_quote>");
		expect((await noteChecker(reviewing("ask"))(note, true)).pending).toBe(true);
		expect((await noteChecker(context(undefined))(note, true)).pending).toBe(true);
		// The next case starts from no owner words.
		await withSql((sql) =>
			sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('owner_words', 'owner_request', 'bot_said')", [
				BOT,
			]),
		);
	});

	it("keeps the owner's recent words for Auto-Review, and the bot message a reply answered", async () => {
		const bot = BOT;
		await withSql(async (sql) => {
			await noteBotSaid(sql, ACCOUNT, bot, "Shall I email Lena the report?");
			await noteOwnerRequest(sql, ACCOUNT, bot, "yes");
		});
		// A bare yes means what the bot proposed, which only the first message after it answers.
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({
			request: "yes",
			earlier: [],
			answered: "Shall I email Lena the report?",
		});
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, "and cc me"));
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({ request: "and cc me", earlier: ["yes"] });
		// A message the owner replied to wins over the bot's last words.
		await withSql(async (sql) => {
			await noteBotSaid(sql, ACCOUNT, bot, "Done.");
			await noteOwnerRequest(sql, ACCOUNT, bot, "send that one too", "Here is the March invoice.");
		});
		const now = Date.now();
		expect((await withSql((sql) => ownerWords(sql, bot, now))).answered).toBe("Here is the March invoice.");
		// Earlier messages count only within the same stretch of chat, at most three of them.
		for (const text of ["one", "two", "three"]) await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, text));
		expect((await withSql((sql) => ownerWords(sql, bot))).earlier).toEqual(["send that one too", "one", "two"]);
		expect((await withSql((sql) => ownerWords(sql, bot, now + 3 * 60 * 60 * 1000))).earlier).toEqual([]);
		// A routine's run is judged on its prompt alone: the owner's chat is not what started it.
		await withSql((sql) =>
			sql.query("UPDATE bot_meta SET value = $1 WHERE bot_id = $2 AND key = 'owner_request'", [
				'Routine "Digest": summarise my inbox',
				bot,
			]),
		);
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({
			request: 'Routine "Digest": summarise my inbox',
			earlier: [],
		});
	});

	it("keeps the outside mark through a helper and a bot message", async () => {
		await withSql((sql) => markOutside(sql, ACCOUNT, BOT, "run1", "email"));
		const helper = "helper-of-run1";
		await withSql((sql) => inherit(sql, ACCOUNT, BOT, "run1", helper));
		const next = `bot-message-from-${helper}`;
		await withSql((sql) => inherit(sql, ACCOUNT, BOT, helper, next));
		expect(await withSql((sql) => isOutside(sql, BOT, next))).toBe(true);
		expect(await withSql((sql) => isOutside(sql, BOT, "unrelated-run"))).toBe(false);
	});

	// ─── Helpers ──────────────────────────────────────────────────────────────

	/** Records `action` and delivers it with retries; returns its id. */
	const recordAndDeliver = async (adapter: WriteAdapter, action: ActionIntent) => {
		const record = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, action));
		await deliverWithRetries(first, ACCOUNT, record.id, adapter);
		return record.id;
	};

	const actionState = (actionId: string) => withSql(async (sql) => (await getAction(sql, actionId))?.state);
});

const sendEmail = (to: string): ActionIntent => ({
	tool: "email.send",
	title: `Email ${to}`,
	target: to,
	args: { to, subject: "Hello", text: "Hi there" },
});

const commentOnPr = (repo: string): ActionIntent => ({
	tool: "github.comment",
	title: `Comment on a pull request in ${repo}`,
	target: repo,
	args: { repo, number: 1, body: "Looks good" },
});

const rule = (action: ActionIntent): Rule => ({ id: "rule-1", kind: "tool", value: action.tool });
const grantFor = (action: ActionIntent): Grant => ({ actions: [action.tool], targets: [action.target!], limits: {} });
const failingReviewer = () => async (): Promise<{ decision: "pass" | "ask" }> => {
	throw new Error("reviewer down");
};

function flakyAdapter(options: { kind: WriteAdapter["kind"]; failAfterSend: boolean }) {
	const adapter = {
		id: "flaky",
		kind: options.kind,
		sends: 0,
		send: async () => {
			adapter.sends++;
			if (options.failAfterSend) throw new Error("connection reset after the request went out");
			return { ok: true as const };
		},
	};
	return adapter;
}
