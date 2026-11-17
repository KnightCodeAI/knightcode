// Local models: a model server on the owner's own computer, reached through the desktop app's link. The desktop here
// is a socket that plays its part: it "connects" where the cloud asks and answers as an OpenAI-compatible server would.
// In a file of its own: these bots run on the real model code, not a scripted model.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { issueTicket } from "../src/auth/tickets.ts";
import type { BotObject } from "../src/bot/bot-object.ts";
import { failureDetail } from "../src/bot/failure-text.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { signedInPrincipal } from "./helpers.ts";

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
const rows = async (bot: DurableObjectStub<BotObject>, owner: Awaited<ReturnType<typeof signedInPrincipal>>) =>
	(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "message" || entry.kind === "event" ? [`${entry.kind}:${entry.text}`] : []));

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const unb64 = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), (char) => char.charCodeAt(0)));

const chunk = (delta: Record<string, unknown>, finish: string | null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "llama3.1:8b", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const chunked = (parts: string[]) => `${parts.map((part) => `${new TextEncoder().encode(part).length.toString(16)}\r\n${part}\r\n`).join("")}0\r\n\r\n`;

/** A desktop app that links, and answers each connection the cloud asks for as the model server at that address. */
async function linkDesktop(accountId: string, ticket: string, allowedHosts?: () => Promise<string[]>) {
	const response = await SELF.fetch(`https://bots.knightcode.dev/api/desktop/${accountId}/link`, { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const seen: { target: string; request: string }[] = [];
	const open = new Map<string, { target: string; request: string }>();
	// As the real app: a private address is connected to only if the account's settings, read at that moment, allow it.
	const allowed = new Map<string, Promise<boolean>>();
	socket.addEventListener("message", async (event) => {
		const frame = JSON.parse(String(event.data)) as { kind: string; id: string; host: string; port: number; data: string };
		if (frame.kind === "proxy-open") {
			open.set(frame.id, { target: `${frame.host}:${frame.port}`, request: "" });
			if (allowedHosts) {
				allowed.set(frame.id, allowedHosts().then((hosts) => hosts.includes(`${frame.host}:${frame.port}`)));
				if (!(await allowed.get(frame.id))) socket.send(JSON.stringify({ kind: "proxy-close", id: frame.id, reason: "refused: not a public address" }));
			}
		}
		if (frame.kind !== "proxy-data" || (await allowed.get(frame.id)) === false) return;
		const connection = open.get(frame.id);
		if (!connection) return;
		connection.request += unb64(frame.data);
		const split = connection.request.indexOf("\r\n\r\n");
		if (split < 0) return;
		const length = Number(/content-length: (\d+)/i.exec(connection.request)?.[1] ?? 0);
		if (new TextEncoder().encode(connection.request.slice(split + 4)).length < length) return;
		open.delete(frame.id);
		seen.push(connection);
		const answer = connection.request.startsWith("GET /v1/models ")
			? `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunked([JSON.stringify({ object: "list", data: [{ id: "llama3.1:8b" }, { id: "qwen2.5-coder:14b" }] })])}`
			: connection.request.startsWith("POST /v1/chat/completions ")
				? `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${chunked([chunk({ role: "assistant", content: "Hello " }, null), chunk({ content: "from home." }, null), chunk({}, "stop"), "data: [DONE]\n\n"])}`
				: "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
		// In uneven pieces, as a network delivers them.
		for (let at = 0; at < answer.length; at += 37) socket.send(JSON.stringify({ kind: "proxy-data", id: frame.id, data: b64(answer.slice(at, at + 37)) }));
		socket.send(JSON.stringify({ kind: "proxy-close", id: frame.id, reason: "end" }));
	});
	socket.send(JSON.stringify({ kind: "auth", ticket }));
	await waitFor(() => env.USER.get(env.USER.idFromName(accountId)).desktopOnline());
	return { socket, seen };
}

it("offers a home model server's chosen models to bots and answers through the desktop app, with the key added in the cloud", async () => {
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const inUser = <T>(work: (instance: UserObject) => Promise<T>) => runInDurableObject(user, (instance) => work(instance as unknown as UserObject).then((value) => value, (error: Error) => `refused: ${error.message}`));

	// With the desktop app closed nothing is reachable, and only plain http addresses are taken.
	expect(await inUser((instance) => instance.findLocalModels("localhost:11434/v1"))).toMatch(/refused: Your computer is not reachable/);
	expect(await inUser((instance) => instance.saveLocalServer({ name: "Ollama", url: "https://localhost:11434/v1", models: [] }))).toMatch(/refused: Use an http:\/\/ address/);

	const desktop = await linkDesktop(owner.accountId, await issueTicket(env, owner, "socket"));
	expect(await user.findLocalModels(" localhost:11434/v1/ ")).toEqual(["llama3.1:8b", "qwen2.5-coder:14b"]);
	expect(desktop.seen[0]).toMatchObject({ target: "localhost:11434" });
	expect(desktop.seen[0]!.request).toMatch(/^GET \/v1\/models HTTP\/1\.1\r\nHost: localhost:11434\r\n/);

	// The owner picks which models bots may use.
	const saved = await user.saveLocalServer({ name: "Ollama", url: "localhost:11434/v1/", key: "sk-home", models: ["llama3.1:8b", "llama3.1:8b"] });
	expect(saved).toMatchObject({ desktopOnline: true, servers: [{ name: "Ollama", url: "http://localhost:11434/v1", models: ["llama3.1:8b"], contextWindow: 32_768, hasKey: true }] });
	expect(JSON.stringify(saved)).not.toContain("sk-home");
	const provider = `local-${saved.servers[0]!.id}`;
	expect((await user.models()).filter((model) => model.provider === provider)).toMatchObject([{ modelId: "llama3.1:8b", name: "llama3.1:8b (Ollama)", images: false }]);
	expect(await inUser((instance) => instance.saveLocalServer({ name: "ollama", url: "localhost:1234", models: [] }))).toBe("refused: Another server already has that name.");

	// The desktop app may connect to that address, for model requests only: never as a page for a bot, and it cannot
	// be slipped into the owner's own list.
	expect((await user.homeRoutingForDesktop()).allowedPrivateHosts).toEqual(["localhost:11434"]);
	expect((await user.homeRouting()).allowedPrivateHosts).toEqual([]);
	expect((await user.updateHomeRouting({ enabled: true, route: "desktop", allowedPrivateHosts: ["localhost:11434", "nas.local"] })).allowedPrivateHosts).toEqual(["nas.local"]);
	expect(await user.homeFetch("http://localhost:11434/api/tags")).toEqual({ ok: false, error: "That address is your local model server. Bots reach it only as a model." });

	// A bot on that model answers, with the server's key added on the way and never held by the bot.
	const bot = env.BOT.get(env.BOT.idFromName("local-model-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider, modelId: "llama3.1:8b" });
	await bot.submit(owner, "hello", "r-1");
	await waitFor(async () => (await rows(bot, owner)).includes("message:Hello from home."));
	const asked = desktop.seen.find((connection) => connection.request.startsWith("POST /v1/chat/completions "))!;
	expect(asked.target).toBe("localhost:11434");
	expect(asked.request).toMatch(/\r\nauthorization: Bearer sk-home\r\n/i);
	expect(asked.request).not.toMatch(/Bearer local/);
	expect(JSON.parse(asked.request.slice(asked.request.indexOf("\r\n\r\n") + 4))).toMatchObject({ model: "llama3.1:8b", stream: true });

	// The app closed: the bot says its model's computer is not reachable.
	desktop.socket.close(1000, "app closed");
	await waitFor(async () => !(await user.desktopOnline()));
	await bot.submit(owner, "still there?", "r-2");
	await waitFor(async () => (await rows(bot, owner)).some((row) => row.includes("Your computer is not reachable")));
	// Said plainly: no error code, no JSON, not cut off mid-word.
	expect((await rows(bot, owner)).at(-1)).toBe(
		"event:llama3.1:8b (Ollama) did not answer (Ollama: Your computer is not reachable: open the KnightCode desktop app on the computer that runs this model, signed in to this account). Add backup models in Settings, AI providers, so your bots can carry on when this happens.",
	);

	// Removed: its models are gone from the account.
	expect((await user.removeLocalServer(saved.servers[0]!.id)).servers).toEqual([]);
	expect((await user.models()).some((model) => model.provider === provider)).toBe(false);
	expect((await user.homeRoutingForDesktop()).allowedPrivateHosts).toEqual(["nas.local"]);
});

it("says a model's error as a person can read it", () => {
	expect(failureDetail('401: {"error":{"message":"Invalid \\"key\\" given.","type":"auth"}}')).toBe('Invalid "key" given');
	expect(failureDetail("Connection\n  error.")).toBe("Connection error");
	const long = failureDetail(`rate limited ${"again and again ".repeat(40)}`);
	expect(long.length).toBeLessThanOrEqual(241);
	expect(long).toMatch(/(again|and)…$/);
});

it("finds the models of a server that is not saved yet: the desktop app may reach it for that one request only", async () => {
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const desktopHosts = async () => (await user.homeRoutingForDesktop()).allowedPrivateHosts;
	const desktop = await linkDesktop(owner.accountId, await issueTicket(env, owner, "socket"), desktopHosts);
	// Nothing is saved, so nothing private is allowed before the request...
	expect(await desktopHosts()).toEqual([]);
	expect(await user.findLocalModels("localhost:11434/v1")).toEqual(["llama3.1:8b", "qwen2.5-coder:14b"]);
	// ...and nothing stays allowed after it, in what the desktop reads or in the owner's own list.
	expect(await desktopHosts()).toEqual([]);
	expect((await user.homeRouting()).allowedPrivateHosts).toEqual([]);
	// A request that fails gives the address up too.
	const refused = await runInDurableObject(user, (instance) => (instance as unknown as UserObject).findLocalModels("localhost:11434/other").then(() => "", (error: Error) => error.message));
	expect(refused).toMatch(/404/);
	expect(await desktopHosts()).toEqual([]);
	desktop.socket.close();
});
