// The first working slice end to end against a real Postgres (skipped without BOTS_TEST_DATABASE_URL), the way the web
// app drives it: sign in with GitHub through the emulator, choose a handle, pick the fake model server's model,
// create a bot, chat over the UI socket and watch the reply stream, steer a run with a second message, Stop one, find
// the thread again in the history route, and a killed process's run resumed by another. Two bots-api processes run
// over one database, as two copies of the image would; the browser's part is plain fetch and a ws client.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import type { ConversationView } from "@knightcode/bots-protocol";
import { openDatabase, openFanout, type Fanout } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import { migrateJobQueue, openJobAdder, type JobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { createEmulator, type Emulator } from "emulate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ApiComposition } from "../src/composition.ts";
import { type ApiServer, startApi } from "../src/server.ts";
import { FAKE_MODELS, startFakeModelServer } from "./support/fake-model-server.ts";

const GITHUB = { clientId: "kb-node-github", clientSecret: "kb-node-github-secret" };
const SECRET = "slice-session-secret";

describe.skipIf(!testServerUrl)("the first working slice", () => {
	let database: TestDatabase;
	let github: Emulator;
	let models: Awaited<ReturnType<typeof startFakeModelServer>>;
	const processes: { api: ApiServer; composition: ApiComposition }[] = [];
	let origin = "";

	/** One bots-api process: its own pool, fanout and job adder over the shared database. */
	async function startProcess(options: { idleMs?: number; leaseTtlMs?: number; modelUrl?: string } = {}) {
		const opened = openDatabase(database.runtimeUrl, { applicationName: "slice", poolMax: 8 });
		const fanout: Fanout = await openFanout({ connectionString: database.runtimeUrl });
		const jobs: JobAdder = await openJobAdder(database.runtimeUrl);
		const composition: ApiComposition = {
			port: 0,
			database: opened,
			fanout,
			jobs,
			expectedMigrations: [],
			sessionSecret: SECRET,
			appOrigin: origin,
			oauth: { appOrigin: origin, github: GITHUB, google: { clientId: "", clientSecret: "" }, emulateGithubUrl: github.url },
			models: { devModel: { url: options.modelUrl ?? models.url, ids: FAKE_MODELS } },
			devRoutes: true,
			async close() {
				await jobs.close();
				await fanout.close();
				await opened.close();
			},
		};
		const api = await startApi(composition, { ...(options.idleMs ? { idleMs: options.idleMs } : {}), ...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}) });
		processes.push({ api, composition });
		return { api, composition, base: `http://127.0.0.1:${api.port}` };
	}

	beforeAll(async () => {
		database = await createTestDatabase();
		await migrateJobQueue(database.ownerUrl, "bots_app");
		models = await startFakeModelServer();
		// The site's origin (APP_ORIGIN), where the OAuth app sends the browser back. Every process shares it, as behind
		// one load balancer; a free port is found for it, and the processes themselves listen on their own.
		const probe = createServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
		origin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
		await new Promise((resolve) => probe.close(resolve));
		github = await createEmulator({
			service: "github",
			port: 0,
			seed: {
				github: {
					users: [{ login: "ada-test", name: "Ada Test", email: "ada@example.com" }],
					oauth_apps: [{ client_id: GITHUB.clientId, client_secret: GITHUB.clientSecret, name: "KnightCode Bots", redirect_uris: [`${origin}/auth/github/callback`] }],
				},
			},
		});
	}, 180_000);

	afterAll(async () => {
		for (const { api, composition } of processes.splice(0)) {
			await api.stop().catch(() => undefined);
			await composition.close().catch(() => undefined);
		}
		await github?.close();
		await models?.close();
		await database?.drop();
	});

	/** A browser's cookie jar for one origin. */
	function browser(base: string) {
		const jar = new Map<string, string>();
		const keep = (response: Response) => {
			for (const header of response.headers.getSetCookie()) {
				const [pair] = header.split(";");
				const [name, ...value] = pair!.split("=");
				if (value.join("=") === "") jar.delete(name!);
				else jar.set(name!, value.join("="));
			}
			return response;
		};
		const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
		return {
			cookie,
			async get(path: string) {
				return keep(await fetch(`${base}${path}`, { headers: { cookie: cookie() }, redirect: "manual" }));
			},
			async post(path: string, body: unknown) {
				return keep(
					await fetch(`${base}${path}`, {
						method: "POST",
						headers: { cookie: cookie(), "content-type": "application/json", origin: base },
						body: JSON.stringify(body),
					}),
				);
			},
			async patch(path: string, body: unknown) {
				return keep(
					await fetch(`${base}${path}`, {
						method: "PATCH",
						headers: { cookie: cookie(), "content-type": "application/json", origin: base },
						body: JSON.stringify(body),
					}),
				);
			},
			keep,
		};
	}

	/** Signs in with GitHub through the emulator's consent page, as the browser does. */
	async function signInWithGitHub(client: ReturnType<typeof browser>): Promise<string> {
		const start = await client.get("/auth/github?next=/");
		expect(start.status).toBe(302);
		const page = await fetch(start.headers.get("location")!);
		const html = await page.text();
		const form = /<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/.exec(html);
		if (!form) throw new Error(`no consent form (status ${page.status})`);
		const fields = new URLSearchParams();
		for (const input of form[2]!.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) fields.set(input[1]!, input[2]!.replace(/&amp;/g, "&"));
		const consent = await fetch(new URL(form[1]!, page.url), { method: "POST", body: fields, redirect: "manual" });
		const back = new URL(consent.headers.get("location")!);
		const done = await client.get(`${back.pathname}${back.search}`);
		expect(done.status).toBe(302);
		return done.headers.get("location")!;
	}

	/** The UI socket, as the web app's ThreadSocket uses it: views by bot, with ops applied in version order. */
	async function uiSocket(base: string, ticket: string) {
		const ws = new WebSocket(`${base.replace("http", "ws")}/api/socket`);
		const views = new Map<string, { version: number; view: ConversationView }>();
		const events: { kind: string }[] = [];
		const errors: string[] = [];
		const streamed = new Map<string, string[]>();
		ws.on("message", (data) => {
			const frame = JSON.parse(data.toString()) as {
				type: string;
				botId?: string;
				version?: number;
				view?: ConversationView;
				ops?: Op[];
				event?: { kind: string };
				code?: string;
			};
			if (frame.type === "event") events.push(frame.event!);
			if (frame.type === "error") errors.push(frame.code!);
			if (!frame.botId) return;
			const held = views.get(frame.botId);
			if (frame.type === "view") views.set(frame.botId, { version: frame.version!, view: frame.view! });
			else if (frame.type === "ops" && held && frame.version === held.version + 1)
				views.set(frame.botId, { version: frame.version, view: applyImmutable(held.view, frame.ops!) });
			const view = views.get(frame.botId)?.view;
			const streaming = view?.entries.find((entry) => entry.kind === "message" && entry.streaming);
			if (streaming?.kind === "message") streamed.set(frame.botId, [...(streamed.get(frame.botId) ?? []), streaming.text]);
		});
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket }));
		const ready = await new Promise<{ type: string }>((resolve) => ws.once("message", (data) => resolve(JSON.parse(data.toString()))));
		expect(ready.type).toBe("ready");
		return {
			ws,
			events,
			errors,
			streamed,
			view: (botId: string) => views.get(botId)?.view,
			messages: (botId: string) =>
				(views.get(botId)?.view.entries ?? []).flatMap((entry) => (entry.kind === "message" && !entry.streaming ? [`${entry.role}: ${entry.text}`] : [])),
			send: (frame: unknown) => ws.send(JSON.stringify(frame)),
		};
	}

	const script = (replies: string[], url = models.url, reset = false) =>
		fetch(`${url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ replies, ...(reset ? { reset: true } : {}) }) });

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
		const list = (await (await client.get("/api/bots")).json()) as { bots: { id: string }[] };
		expect(list.bots.map((b) => b.id)).toEqual([bot.id]);
		// Another account's bot is no bot at all.
		const stranger = browser(front.base);
		await stranger.post("/__dev/session", {});
		expect((await stranger.get(`/api/bots/${bot.id}`)).status).toBe(404);

		const { ticket } = (await (await client.post("/api/tickets", { scope: "socket" })).json()) as { ticket: string };
		const socket = await uiSocket(front.base, ticket);
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id)).toBeDefined();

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
		const history = (await (await client.get(`/api/bots/${bot.id}/history`)).json()) as ConversationView;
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
		await expect.poll(() => socket.view(bot.id)).toBeDefined();

		await script([`First try ${Array.from({ length: 400 }, (_, i) => `y${i}`).join(" ")}.`], doomedModels.url);
		// A reply an earlier test scripted but never used (a Stop before the request went out) must not answer this run.
		await script(["Answered after the restart."], models.url, true);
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
		const dead = processes.find((process) => process.api === doomed.api)!;
		processes.splice(processes.indexOf(dead), 1);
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
