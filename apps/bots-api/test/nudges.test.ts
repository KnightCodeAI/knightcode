// Automatic preparation end to end on Node, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL), the
// Composio emulator's Gmail and the fake model: the heartbeat finds a changed source and queues a check, the server
// reads the mail before the model, the observer (with only its own tools) saves prepared work, and the server nudges
// once: a card in the bot's chat and an inbox item. Nothing changed is not checked again, and the owner's answer
// closes the matter. Learned from the reference project's proactivity tests.
import { nudgeAppEvent, runNudges } from "@knightcode/bots-adapters";
import { fingerprint } from "@knightcode/bots-core/nudges";
import { hostEntries } from "@knightcode/bots-core/threads";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { InboxItem, PreparedWork, SourceCoverage } from "@knightcode/bots-protocol";
import { ComposioClient } from "@knightcode/bots-adapters/providers/integration/composio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { COMPOSIO_TEST_KEY, startComposio } from "./support/composio-emulator.ts";

describe.skipIf(!testServerUrl)("nudges", () => {
	let harness: ApiHarness;
	let composio: Awaited<ReturnType<typeof startComposio>>;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		composio = await startComposio();
		const provider = new ComposioClient({ apiKey: COMPOSIO_TEST_KEY, baseUrl: composio.url });
		front = (await harness.start({ idleMs: 30_000, connectors: { integration: provider, allowPrivate: [], sandboxOrigin: "http://sandbox.test" } })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await composio?.close();
	});

	const models = (path: string) => `${harness.models.url.slice(0, -"/v1".length)}${path}`;
	const process = () => harness.processes[0]!.api;
	const checks = (botId: string) => harness.database.query<{ status: string }>("SELECT status FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at", [botId]);
	const nudgeCards = async (accountId: string, botId: string) => {
		const pool = harness.processes[0]!.composition.database.pool;
		return (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId))).flatMap((entry) =>
			entry.kind === "card" && entry.card.type === "nudge" ? [{ id: entry.id, ...entry.card }] : [],
		);
	};

	/** A bot with Gmail connected, given Gmail, with automatic preparation on. */
	async function watcher(name: string) {
		const account = await accountWithBot(front, name);
		const started = (await (await account.client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await fetch(`${started.authorizeUrl}&allow=1`, { redirect: "manual" });
		await account.client.get("/api/catalog");
		await account.client.put(`/api/bots/${account.bot.id}/apps`, { appIds: ["gmail"] });
		await account.client.patch(`/api/bots/${account.bot.id}`, { preparation: true });
		return account;
	}

	it("reads a changed source before the model, prepares work in a read-only observer and nudges once", async () => {
		const { client, bot, accountId } = await watcher("Watcher");
		const version = fingerprint([["m-204", ["INBOX", "UNREAD"]]]).slice(0, 32);
		const save = {
			action: "save",
			matterKey: "overdue INV-204",
			primary: { sourceId: "mail:gmail", id: "t-204" },
			category: "Overdue invoice",
			title: "Reply about INV-204",
			summary: "Ana asks when overdue invoice INV-204 (EUR 1,400) will be paid. I drafted a reply.",
			benefit: "Ana gets a date and stops chasing.",
			delayCost: "She is waiting on an answer.",
			draft: "Subject: Re: Invoice INV-204\n\nHi Ana,\n\nThanks for the reminder. Payment of EUR 1,400 for INV-204 goes out this week.\n\nBest regards",
			unknowns: ["When the payment will actually go out."],
			sources: [{ sourceId: "mail:gmail", id: "t-204", version }],
			impact: "medium",
			delivery: "offer",
			evidence: "strong",
			deadline: null,
			nextCheck: null,
			materialChange: "none",
		};
		await fetch(models("/__script"), {
			method: "POST",
			body: JSON.stringify({ reset: true, forBot: { Watcher: [{ tool: "proactive_issue", args: { input: save } }, "Prepared."] } }),
		});
		const since = Date.now();
		await runNudges(process().nudges, accountId, bot.id);
		await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);

		// One nudge: a card in the chat and an item in the inbox, both linking to the matter.
		const [card, ...others] = await nudgeCards(accountId, bot.id);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ title: "Reply about INV-204", summary: save.summary, state: "offered" });
		const items = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(items.find((item) => item.kind === "nudge")).toMatchObject({ botId: bot.id, entryId: card!.id, done: false });
		const listed = (await (await client.get(`/api/bots/${bot.id}/prepared`)).json()) as { items: PreparedWork[]; coverage: SourceCoverage[] };
		expect(listed.items).toEqual([expect.objectContaining({ id: card!.matterId, state: "offered", draft: save.draft })]);
		expect(listed.coverage).toEqual([expect.objectContaining({ sourceId: "mail:gmail", status: "ready" })]);

		// The observer was offered only its own tools, and read the mail the server had already read for it.
		const requests = ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; tools: string[]; start: number; user: string }[] }).requests.filter(
			(request) => request.bot === "Watcher" && request.start >= since,
		);
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) expect([...request.tools].sort()).toEqual(["proactive_issue", "read_source", "start_task"]);
		expect(requests[0]!.user).toContain("sourceReads");

		// Nothing changed: the next heartbeat queues no check, and the matter does not nudge again.
		await runNudges(process().nudges, accountId, bot.id);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect((await checks(bot.id)).rows).toHaveLength(1);
		expect(await nudgeCards(accountId, bot.id)).toHaveLength(1);

		// The owner's answer closes it: the card says so and the inbox item is done.
		const dismissed = (await (await client.post(`/api/prepared/${card!.matterId}`, { action: "dismiss" })).json()) as PreparedWork;
		expect(dismissed.state).toBe("dismissed");
		expect((await nudgeCards(accountId, bot.id))[0]).toMatchObject({ state: "dismissed" });
		const after = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(after.find((item) => item.entryId === card!.id)?.done ?? true).toBe(true);
		expect((await client.post("/api/prepared/prep_missing", { action: "dismiss" })).status).toBe(404);
	}, 90_000);

	/** The save a check's observer makes for the overdue invoice, with the mail's version now and its kind of change. */
	const saveFor = (labels: string[], materialChange: string, summary = "Ana asks when overdue invoice INV-204 will be paid.") => ({
		action: "save",
		matterKey: "overdue INV-204",
		primary: { sourceId: "mail:gmail", id: "t-204" },
		category: "Overdue invoice",
		title: "Reply about INV-204",
		summary,
		benefit: "Ana gets a date.",
		delayCost: "She is waiting.",
		draft: "Hi Ana, payment goes out this week.",
		unknowns: [],
		sources: [{ sourceId: "mail:gmail", id: "t-204", version: fingerprint([["m-204", labels]]).slice(0, 32) }],
		impact: "medium",
		delivery: "offer",
		evidence: "strong",
		deadline: null,
		nextCheck: null,
		materialChange,
	});
	const received = (labelIds: string[]) =>
		fetch(`${composio.url}/__received`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ labelIds }) });

	/** One heartbeat whose check the observer answers with `save`; resolves once the check settled. */
	async function check(name: string, accountId: string, botId: string, save: object) {
		const before = (await checks(botId)).rows.length;
		await fetch(models("/__script"), { method: "POST", body: JSON.stringify({ reset: true, forBot: { [name]: [{ tool: "proactive_issue", args: { input: save } }, "Prepared."] } }) });
		await runNudges(process().nudges, accountId, botId);
		await expect.poll(async () => (await checks(botId)).rows.slice(before).map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);
	}

	it("keeps a dismissed matter closed on a new version alone, and nudges again when its condition changes", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Closer");
		await check("Closer", accountId, bot.id, saveFor(["INBOX", "UNREAD"], "none"));
		const [first] = await nudgeCards(accountId, bot.id);
		await client.post(`/api/prepared/${first!.matterId}`, { action: "dismiss" });

		// The mail changed (read now) and an app event says so: the matter stays dismissed, with no new nudge.
		await received(["INBOX"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "New email from Ana");
		await check("Closer", accountId, bot.id, saveFor(["INBOX"], "none"));
		expect(await nudgeCards(accountId, bot.id)).toHaveLength(1);

		// A real change of condition with changed evidence opens it again, and it nudges once more.
		await received(["INBOX", "IMPORTANT"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "Ana wrote again: payment is now 30 days late");
		await check("Closer", accountId, bot.id, saveFor(["INBOX", "IMPORTANT"], "condition_changed", "Ana now says the invoice is 30 days late."));
		const cards = await nudgeCards(accountId, bot.id);
		expect(cards).toHaveLength(2);
		expect(cards[1]).toMatchObject({ state: "offered", summary: "Ana now says the invoice is 30 days late." });
		expect(cards[1]!.matterId).not.toBe(first!.matterId);
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it("starts a task in the chat only for work the owner's notification rule asks for", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Tasker");
		const startTask = { tool: "start_task", args: { key: "reply INV-204", brief: "Reply to Ana about INV-204 with a payment date." } };
		const started = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; recent: string }[] }).requests.some(
				(request) => request.bot === "Tasker" && request.recent.includes("Your automatic preparation started this task"),
			);
		const checkWith = async (script: unknown[]) => {
			const before = (await checks(bot.id)).rows.length;
			await fetch(models("/__script"), { method: "POST", body: JSON.stringify({ reset: true, forBot: { Tasker: script } }) });
			await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(async () => (await checks(bot.id)).rows.slice(before).map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);
		};
		// No rule: refused, so nothing reaches the chat.
		await checkWith([startTask, "Done."]);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await started()).toBe(false);
		// The owner asked for it: the task starts in the chat, once per key.
		await client.patch("/api/settings/preparation", { rule: "Reply to clients who ask about invoices." });
		await received(["INBOX"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "New email from Ana");
		await checkWith([startTask, "Done."]);
		await expect.poll(started, { timeout: 30_000 }).toBe(true);
		await client.patch("/api/settings/preparation", { rule: "" });
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it("holds routine checks during quiet hours without asking the model", async () => {
		const { client, bot, accountId } = await watcher("Sleeper");
		const hhmm = (offset: number) => new Date(Date.now() + offset).toISOString().slice(11, 16);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: true, start: hhmm(-3_600_000), end: hhmm(3_600_000) } });
		const since = Date.now();
		await runNudges(process().nudges, accountId, bot.id);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect((await checks(bot.id)).rows).toEqual([]);
		const requests = ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; start: number }[] }).requests;
		expect(requests.filter((request) => request.bot === "Sleeper" && request.start >= since)).toEqual([]);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: false, start: "22:00", end: "07:00" } });
	}, 60_000);

	it("closes a matter from the owner's own words in the chat", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Listener");
		await check("Listener", accountId, bot.id, saveFor(["INBOX", "UNREAD"], "none"));
		const [card] = await nudgeCards(accountId, bot.id);
		await fetch(models("/__script"), {
			method: "POST",
			body: JSON.stringify({
				reset: true,
				forBot: {
					Listener: [
						{ tool: "tool_search", args: { query: "prepared_update" } },
						{ tool: "prepared_update", args: { id: card!.matterId, action: "handled" } },
						"Marked it done.",
					],
				},
			}),
		});
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "I already paid Ana, that one is done", requestId: "r-done" });
		await expect.poll(async () => ((await (await client.get(`/api/prepared/${card!.matterId}`)).json()) as PreparedWork).state, { timeout: 30_000 }).toBe("resolved");
		expect((await nudgeCards(accountId, bot.id))[0]).toMatchObject({ state: "resolved" });
		socket.ws.close();
	}, 90_000);

	it("prepares nothing while paused or with preparation off, and keeps the allowance", async () => {
		const { client, bot, accountId } = await watcher("Pauser");
		await client.patch("/api/settings/preparation", { paused: true });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		await client.patch("/api/settings/preparation", { paused: false, allowanceUsd: 0 });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		await client.patch("/api/settings/preparation", { allowanceUsd: 5 });
		await client.patch(`/api/bots/${bot.id}`, { preparation: false });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		const settings = (await (await client.get("/api/settings/preparation")).json()) as { settings: { allowanceUsd: number; paused: boolean }; spentUsd: number };
		expect(settings).toMatchObject({ settings: { allowanceUsd: 5, paused: false }, spentUsd: 0 });
	}, 60_000);
});
