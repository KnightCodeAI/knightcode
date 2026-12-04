// packages/bots-protocol/test/fake.test.ts
import { expect, it } from "vitest";
import { createApiClient, createFakeBackend, decodeFrame, encodeFrame } from "../src/index.ts";

it("creates a bot through the API", async () => {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.test");
	const bot = await api.createBot({ name: "Reviewer" });
	expect((await api.listBots({})).bots.map((b) => b.id)).toContain(bot.id);
});

it("streams a reply as view, ops, and a final assistant entry", async () => {
	const fake = createFakeBackend();
	const socket = fake.connect();
	const frames: unknown[] = [];
	socket.addEventListener("message", (e) => frames.push(decodeFrame(String(e.data))));
	socket.send(encodeFrame({ type: "auth", ticket: "fake" }));
	socket.send(encodeFrame({ type: "subscribe", botId: fake.seed.bots[0].id }));
	socket.send(encodeFrame({ type: "submit", botId: fake.seed.bots[0].id, text: "hello", requestId: "r1" }));
	await fake.clock.runAll();
	expect(frames.some((f: any) => f.type === "view")).toBe(true);
	expect(frames.filter((f: any) => f.type === "ops").length).toBeGreaterThan(1);
});

it("runs an approved action once even when answered twice", async () => {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.test");
	const [approval] = fake.seed.approvals;
	await Promise.all([
		api.answerApproval({ id: approval.id, decision: "allow" }),
		api.answerApproval({ id: approval.id, decision: "allow" }),
	]);
	expect(fake.executed(approval.id)).toBe(1);
});

it("works its computer with labelled steps when asked to browse, then hands the screen over to sign in", async () => {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.test");
	const botId = fake.seed.bots[0].id;
	// The seed's computer is awake, as a run on it would find it.
	expect((await api.getComputer({})).status).toBe("awake");
	const socket = fake.connect();
	const frames: any[] = [];
	socket.addEventListener("message", (e) => frames.push(decodeFrame(String(e.data))));
	socket.send(encodeFrame({ type: "auth", ticket: "fake" }));
	socket.send(encodeFrame({ type: "subscribe", botId }));
	socket.send(
		encodeFrame({ type: "submit", botId, text: "Open the browser and sign in to example.com", requestId: "r1" }),
	);
	await fake.clock.runAll();
	const events = frames.filter((f) => f.type === "event").map((f) => f.event);
	const steps = events.filter((e) => e.kind === "screen-step" && e.botId === botId).map((e) => e.label);
	expect(steps[0]).toBe("Opening example.com");
	expect(steps).toContain("Typing");
	expect(events.some((e) => e.kind === "cursor" && e.botId === botId)).toBe(true);
	const inbox = (await api.listInbox({})).items.filter(
		(item) => item.kind === "takeover" && item.botId === botId && !item.done,
	);
	expect(inbox.map((item) => item.title)).toEqual(["Sign in to example.com"]);
	const card = frames
		.filter((f) => f.type === "ops")
		.flatMap((f) => f.ops)
		.some((op: unknown) => JSON.stringify(op).includes("Sign in to example.com"));
	expect(card).toBe(true);
});
