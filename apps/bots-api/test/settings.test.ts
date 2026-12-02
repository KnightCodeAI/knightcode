// The account's model and network settings on Node (node-runtime.md section 11.17), against a real Postgres (skipped
// without BOTS_TEST_DATABASE_URL) and the fake model server: backup models (only the account's own, each once) and a run
// that carries on with the backup when the bot's model fails, or says what failed when there is none; home routing,
// Tailscale and 1Password's settings. From the Worker's backup-models.test.ts (its first two cases; the thinking-level
// case's rule is the first case's), with the run driven through the fake model server, which now refuses on request.
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot, HomeRouting, Tailscale } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("settings", () => {
	let harness: ApiHarness;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};
	const model = (path: string, body?: unknown) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
	const requests = async (bot: string) =>
		((await (await model("/__requests")).json()) as { requests: { bot?: string; model: string }[] }).requests.filter((request) => request.bot === bot);
	/** The rows the owner sees for `text`'s run, once it ends with `last` shown. */
	const run = async (client: Parameters<typeof socketTicket>[0], botId: string, text: string, last: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		const rows = () =>
			(socket.view(botId)?.entries ?? []).flatMap((entry) => (entry.kind === "message" || entry.kind === "event" ? [`${entry.kind}:${entry.text}`] : []));
		await expect.poll(() => rows().some((row) => row.includes(last)), { timeout: 30_000 }).toBe(true);
		socket.ws.close();
		return rows();
	};

	it("keeps only the account's own models as backups, each once, with a thinking level only where the model has one", async () => {
		const { client } = await accountWithBot(front, "Keeper");
		const kept = await json<{ models: unknown[] }>(
			await client.put("/api/settings/backup-models", {
				models: [
					{ provider: "fake", modelId: "fake-fast", thinking: "low" },
					{ provider: "fake", modelId: "fake-fast" },
					{ provider: "elsewhere", modelId: "not-mine" },
				],
			}),
		);
		// The fake models do not reason, so the level is dropped.
		expect(kept.models).toEqual([{ provider: "fake", modelId: "fake-fast" }]);
		expect((await json<{ models: unknown[] }>(await client.get("/api/settings/backup-models"))).models).toEqual(kept.models);
	});

	it("refuses a model for using the computer that cannot read images, or that the account does not have", async () => {
		const { client } = await accountWithBot(front, "Viewer");
		const text = await client.put("/api/settings/computer-model", { model: { provider: "fake", modelId: "fake-fast" } });
		expect(text.status).toBe(400);
		expect(await text.text()).toMatch(/cannot read images/);
		const missing = await client.put("/api/settings/computer-model", { model: { provider: "elsewhere", modelId: "not-mine" } });
		expect(missing.status).toBe(400);
		// Nothing kept: bots use their own models.
		expect(await json<{ model?: unknown }>(await client.get("/api/settings/computer-model"))).toEqual({});
		expect(await json<{ model?: unknown }>(await client.put("/api/settings/computer-model", {}))).toEqual({});
	});

	it("says what failed when there is no backup, and carries on with the backup when there is one", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Faller");
		await model("/__script", { forBot: { Faller: [{ error: "401 Unauthorized: invalid api key" }] } });
		const alone = await run(client, bot.id, "hello", "did not answer");
		expect(alone.at(-1)).toMatch(/^event:.* did not answer \(401 Unauthorized: invalid api key\)\. Add backup models in Settings/);

		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await model("/__script", { forBot: { Faller: [{ error: "401 Unauthorized: invalid api key" }, "From the backup."] } });
		const rows = await run(client, bot.id, "hello again", "From the backup.");
		expect(rows.some((row) => /^event:.* did not answer\. Carrying on with /.test(row))).toBe(true);
		// The backup answered; the bot's own model is still its setting.
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-fast");
		expect((await json<{ model?: { modelId: string } }>(await client.get(`/api/bots/${bot.id}`))).model?.modelId).toBe("fake-model");
		// It failed twice in a row, so it rests 6 minutes: the next run stays on the backup instead of trying it again.
		const rests = async () =>
			(await harness.database.query<{ value: Record<string, { until: number; failures: number }> }>("SELECT value FROM account_docs WHERE account_id = $1 AND key = 'model-rest'", [accountId])).rows[0]?.value ?? {};
		const rested = (await rests())["fake/fake-model"]!;
		expect(rested.failures).toBe(2);
		expect(rested.until - Date.now()).toBeGreaterThan(5 * 60_000);
		await model("/__script", { forBot: { Faller: ["Still the backup."] } });
		await run(client, bot.id, "and again", "Still the backup.");
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-fast");
		// Once the rest is over, the next run goes back to the bot's own model, and its answer ends the failures.
		await harness.database.query("UPDATE account_docs SET value = jsonb_set(value, '{fake/fake-model,until}', '0') WHERE account_id = $1 AND key = 'model-rest'", [accountId]);
		await model("/__script", { forBot: { Faller: ["Home again."] } });
		await run(client, bot.id, "and once more", "Home again.");
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-model");
		await expect.poll(async () => (await rests())["fake/fake-model"], { timeout: 10_000 }).toBeUndefined();
	}, 120_000);

	it("offers Try again on the note that ends a failed run, and runs it again once", async () => {
		const { client, bot } = await accountWithBot(front, "Retrier");
		await model("/__script", { forBot: { Retrier: [{ error: "401 Unauthorized: invalid api key" }, "Answered on the second try."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: `r-${crypto.randomUUID()}` });
		const note = () => socket.view(bot.id)?.entries.findLast((entry) => entry.kind === "event");
		await expect.poll(() => note(), { timeout: 30_000 }).toMatchObject({ kind: "event", retry: true });
		const id = note()!.id;
		socket.send({ type: "retry", botId: bot.id, entryId: id });
		await expect
			.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text === "Answered on the second try."), { timeout: 30_000 })
			.toBe(true);
		// The note no longer offers it, and a second tap asks the model nothing more.
		expect(socket.view(bot.id)?.entries.find((entry) => entry.id === id)).not.toHaveProperty("retry");
		const asked = (await requests("Retrier")).length;
		socket.send({ type: "retry", botId: bot.id, entryId: id });
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect((await requests("Retrier")).length).toBe(asked);
		socket.ws.close();
	}, 60_000);

	it("stores home routing, Tailscale and 1Password's state", async () => {
		const { client } = await accountWithBot(front, "Router");
		expect(await json<HomeRouting>(await client.get("/api/settings/home-routing"))).toEqual({ enabled: false, route: "desktop", failClosed: true, allowedPrivateHosts: [] });
		expect(await json<HomeRouting>(await client.patch("/api/settings/home-routing", { enabled: true, allowedPrivateHosts: ["192.168.1.5:8080"] }))).toMatchObject({
			enabled: true,
			route: "desktop",
			allowedPrivateHosts: ["192.168.1.5:8080"],
		});
		expect(await json<Tailscale>(await client.post("/api/settings/tailscale", { authKey: "tskey-auth-test", exitNode: "home" }))).toEqual({ joined: true, hasKey: true, exitNode: "home" });
		expect(await json<Tailscale>(await client.get("/api/settings/tailscale"))).toEqual({ joined: true, hasKey: true, exitNode: "home" });
		expect(await json<Tailscale>(await client.delete("/api/settings/tailscale"))).toEqual({ joined: false, hasKey: false });
		expect(await json(await client.get("/api/settings/1password"))).toEqual({ connected: false, available: false });
		expect((await client.post("/api/settings/1password", { token: "x" })).status).toBe(503);
	}, 60_000);

	it("stores a bot's name trimmed and refuses one that is only spaces, on create and on rename", async () => {
		const { client, bot } = await accountWithBot(front, "Namer");
		const blank = await client.post("/api/bots", { name: "   " });
		expect(blank.status).toBe(400);
		expect(((await blank.json()) as { error: string }).error).toBe("name_required");
		const padded = await json<{ id: string; name: string }>(await client.post("/api/bots", { name: "  Padded  " }));
		expect(padded.name).toBe("Padded");
		const rename = await client.patch(`/api/bots/${bot.id}`, { name: " " });
		expect(rename.status).toBe(400);
		expect(((await json<{ name: string }>(await client.get(`/api/bots/${bot.id}`))).name)).toBe("Namer");
	});

	it("gives a bot made from a template its example tasks, and keeps the owner's own trimmed, once each, three at most", async () => {
		const { client, bot } = await accountWithBot(front, "Starter");
		expect((await json<Bot>(await client.get(`/api/bots/${bot.id}`))).starters).toBeUndefined();
		const reviewer = await json<Bot>(await client.post("/api/bots", { name: "Reviewer", templateId: "pr-reviewer" }));
		expect(reviewer.starters).toHaveLength(3);
		expect(reviewer.starters?.[0]).toBe("Review my latest open pull request");
		const edited = await json<Bot>(
			await client.patch(`/api/bots/${bot.id}`, { starters: ["  Plan   my week ", "", "Plan my week"] }),
		);
		expect(edited.starters).toEqual(["Plan my week"]);
		const tooMany = await client.patch(`/api/bots/${bot.id}`, { starters: ["a", "b", "c", "d"] });
		expect(tooMany.status).toBe(400);
		expect((await json<Bot>(await client.patch(`/api/bots/${bot.id}`, { starters: [] }))).starters).toBeUndefined();
	});
});
