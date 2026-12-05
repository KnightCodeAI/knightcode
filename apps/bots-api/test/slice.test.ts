// The first working slice end to end against a real Postgres (skipped without BOTS_TEST_DATABASE_URL), the way the web
// app drives it: sign in with GitHub through the emulator, choose a handle, pick the fake model server's model,
// create a bot, chat over the UI socket and watch the reply stream, steer a run with a second message, Stop one, find
// the thread again in the history route, and a killed process's run resumed by another. Two bots-api processes run
// over one database, as two copies of the image would; the browser's part is plain fetch and a ws client.
import type { ConversationView } from "@knightcode/bots-protocol";
import { testServerUrl } from "@knightcode/bots-db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiHarness, browser, openApiHarness, signInWithGitHub, uiSocket } from "./support/api-harness.ts";
import { startFakeModelServer } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("the first working slice", () => {
	let harness: ApiHarness;
	const startProcess: ApiHarness["start"] = (options) => harness.start(options);
	const script: ApiHarness["script"] = (replies, url, reset) => harness.script(replies, url, reset);

	beforeAll(async () => {
		harness = await openApiHarness();
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	it("signs in, creates a bot, chats with a streamed reply, steers, stops, and keeps the thread", async () => {
		const front = await startProcess({ idleMs: 30_000 });
		const client = browser(front.base);
		expect((await client.get("/api/account")).status).toBe(401);

		// GitHub sign-in: a new account is sent to choose its handle.
		expect(await signInWithGitHub(client)).toBe("/handle?next=%2F");
		const handle = `ada-${Date.now().toString(36).slice(-6)}`;
		expect(await (await client.post("/api/account/handle", { handle })).json()).toEqual({ result: "ok" });
		const account = (await (await client.get("/api/account")).json()) as { id: string; handle: string; name: string };
		expect(account).toMatchObject({ handle, name: "Ada Test" });
		expect(((await (await client.get("/api/account/sign-in")).json()) as { methods: { kind: string }[] }).methods.map((m) => m.kind)).toEqual(["github"]);

		// The fake model server is a provider like any other: its model is chosen for new bots.
		const offered = (await (await client.get("/api/models")).json()) as { models: { provider: string; modelId: string }[] };
		expect(offered.models).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "fake", modelId: "fake-model" })]));
		expect((await client.patch("/api/account", { defaultModel: { provider: "fake", modelId: "fake-model" } })).status).toBe(200);

		const bot = (await (await client.post("/api/bots", { name: "Echo" })).json()) as { id: string; name: string; main?: boolean; model: { modelId: string } };
		expect(bot).toMatchObject({ name: "Echo", main: true, model: { modelId: "fake-model" } });
		// A model no catalog has is refused when it is saved, not later in a run: the bot keeps its model.
		const unknown = { provider: "fake", modelId: "no-such-model" };
		for (const refused of [await client.patch(`/api/bots/${bot.id}`, { model: unknown }), await client.post("/api/bots", { name: "Nomodel", model: unknown })]) {
			expect(refused.status).toBe(400);
			expect(await refused.json()).toEqual({ error: "invalid", message: "Unknown model for that provider." });
		}
		expect((await (await client.get(`/api/bots/${bot.id}`)).json()) as { model: { modelId: string } }).toMatchObject({ model: { modelId: "fake-model" } });
		expect((await client.patch(`/api/bots/${bot.id}`, { model: { provider: "fake", modelId: "fake-model" } })).status).toBe(200);
		// A bot moves only into a section the sidebar has.
		const missing = await client.patch(`/api/bots/${bot.id}`, { sectionId: "no-such-section" });
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as { message: string }).message).toBe("That section does not exist.");
		await client.put("/api/sections", { sections: [{ id: "work", name: "Work", itemIds: [] }] });
		expect(((await (await client.patch(`/api/bots/${bot.id}`, { sectionId: "work" })).json()) as { sectionId?: string }).sectionId).toBe("work");
		const list = (await (await client.post("/api/bots/query", {})).json()) as { bots: { id: string }[] };
		expect(list.bots.map((b) => b.id)).toEqual([bot.id]);
		// Another account's bot is no bot at all.
		const stranger = browser(front.base);
		await stranger.post("/__dev/session", {});
		expect((await stranger.get(`/api/bots/${bot.id}`)).status).toBe(404);

		const { ticket } = (await (await client.post("/api/tickets", { scope: "socket" })).json()) as { ticket: string };
		const socket = await uiSocket(front.base, ticket);
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();

		// A reply long enough to watch it stream in.
		const reply = `Here is a longer answer, ${Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ")}, and that is all.`;
		await script([reply]);
		socket.send({ type: "submit", botId: bot.id, text: "Hello there, Echo", requestId: "r1" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 20_000 }).toEqual(["user: Hello there, Echo", `assistant: ${reply}`]);
		// It streamed: the client saw the answer grow before it was whole.
		expect(new Set(socket.streamed.get(bot.id)).size).toBeGreaterThan(3);
		await expect.poll(() => socket.view(bot.id)?.running).toBe(false);
		await expect.poll(() => socket.events.map((event) => event.kind)).toEqual(expect.arrayContaining(["bot-status", "bot-activity"]));

		// A second message while the bot answers steers the run: it is answered in the same conversation.
		await script([`Slow ${Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ")} done.`, "Steered and done."]);
		socket.send({ type: "submit", botId: bot.id, text: "Tell me a long story", requestId: "r2" });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
		socket.send({ type: "submit", botId: bot.id, text: "and make it short", requestId: "r3" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: Steered and done.");
		expect(socket.messages(bot.id)).toContain("user: and make it short");

		// Stop ends a run mid-answer.
		await script([`Never finished ${Array.from({ length: 200 }, (_, i) => `x${i}`).join(" ")}.`]);
		socket.send({ type: "submit", botId: bot.id, text: "Count to two hundred", requestId: "r4" });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
		socket.send({ type: "stop", botId: bot.id });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(false);
		expect(socket.messages(bot.id).some((line) => line.includes("x199"))).toBe(false);

		// The thread after a reload: the history route, served from what any process stored.
		const history = (await (await client.post(`/api/bots/${bot.id}/history`, {})).json()) as ConversationView;
		const texts = history.entries.flatMap((entry) => (entry.kind === "message" ? [entry.text] : []));
		expect(texts).toEqual(expect.arrayContaining(["Hello there, Echo", reply, "and make it short", "Steered and done."]));
		socket.ws.close();
	}, 120_000);

	it("resumes a run on another process when the one running it dies mid-answer", async () => {
		// Each process reaches the model on its own connection; the doomed one's dies with it, as in a real crash.
		const doomedModels = await startFakeModelServer();
		const doomed = await startProcess({ idleMs: 30_000, leaseTtlMs: 1_500, modelUrl: doomedModels.url });
		const survivor = await startProcess({ idleMs: 30_000, leaseTtlMs: 1_500 });
		const client = browser(doomed.base);
		const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
		await client.patch("/api/account", { defaultModel: { provider: "fake", modelId: "fake-model" } });
		const bot = (await (await client.post("/api/bots", { name: "Phoenix" })).json()) as { id: string };
		const { ticket } = (await (await client.post("/api/tickets", { scope: "socket" })).json()) as { ticket: string };
		// The run starts on the doomed process, which received the message; the user's socket is on the survivor.
		const doomedSocket = await uiSocket(doomed.base, (await (await client.post("/api/tickets", { scope: "socket" })).json()).ticket);
		doomedSocket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => doomed.api.runner.running(), { timeout: 10_000 }).toContain(bot.id);
		const socket = await uiSocket(survivor.base, ticket);
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();

		await script([`First try ${Array.from({ length: 400 }, (_, i) => `y${i}`).join(" ")}.`], doomedModels.url);
		// A reply an earlier test scripted but never used (a Stop before the request went out) must not answer this run.
		await script(["Answered after the restart."], harness.models.url, true);
		doomedSocket.send({ type: "submit", botId: bot.id, text: "Please answer", requestId: "p1" });
		// Mid-answer: the model is streaming to the doomed process, and the survivor's socket shows it coming in.
		const inFlight = async () =>
			((await (await fetch(`${doomedModels.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { start: number; end?: number }[] }).requests.some(
				(request) => request.end === undefined,
			);
		await expect.poll(inFlight, { timeout: 10_000 }).toBe(true);
		await expect.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.streaming), { timeout: 10_000 }).toBe(true);
		expect(await inFlight()).toBe(true);
		expect(survivor.api.runner.running()).not.toContain(bot.id);

		// A crash: nothing is drained or released; the lease lapses and the connections die.
		const dead = harness.processes.find((process) => process.api === doomed.api)!;
		harness.processes.splice(harness.processes.indexOf(dead), 1);
		doomedSocket.ws.terminate();
		dead.api.server.closeAllConnections();
		// The database first: a dead process commits nothing more, not even what the cut-off stream would leave.
		await dead.composition.close();
		doomedModels.server.closeAllConnections();
		await doomedModels.close();

		// The survivor's recovery: the lapsed lease is taken and the run resumes from its last stored step.
		await expect
			.poll(
				async () => {
					await survivor.api.runner.wake(bot.id, accountId);
					return socket.messages(bot.id).at(-1);
				},
				{ timeout: 30_000, interval: 1_000 },
			)
			.toBe("assistant: Answered after the restart.");
		// The run resumed from its last stored step and answered once. What the model had streamed before the crash stays
		// as an aborted answer when a partial was committed (durable spec, section 5.5), never as a finished one.
		const lines = socket.messages(bot.id);
		expect(lines[0]).toBe("user: Please answer");
		expect(lines.at(-1)).toBe("assistant: Answered after the restart.");
		expect(lines.filter((line) => line === "assistant: Answered after the restart.")).toHaveLength(1);
		const interrupted = lines.slice(1, -1);
		expect(interrupted.length).toBeLessThanOrEqual(1);
		for (const line of interrupted) expect(line).toMatch(/^assistant: First try/);
		expect(lines.some((line) => line.includes("y399"))).toBe(false);
		socket.ws.close();
	}, 120_000);

	it("deletes a test account and its bots (development only)", async () => {
		const front = await startProcess();
		const client = browser(front.base);
		const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
		await client.patch("/api/account", { defaultModel: { provider: "fake", modelId: "fake-model" } });
		await client.post("/api/bots", { name: "Doomed" });
		const deleted = await fetch(`${front.base}/__dev/delete`, { method: "POST", headers: { origin: front.base }, body: JSON.stringify({ accountId }) });
		expect(await deleted.json()).toMatchObject({ bots: 1 });
		expect((await client.get("/api/account")).status).toBe(401);
	}, 60_000);
});
