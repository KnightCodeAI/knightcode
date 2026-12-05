// Files end to end on Node (node-runtime.md section 11): the Worker's file tests, driven through bots-api's routes and
// the bot's run over a real Postgres (skipped without BOTS_TEST_DATABASE_URL), with the shared in-memory bucket.
// From user.test.ts: a file is stored sealed and knowledge files list per bot. From api.test.ts: the Library pins a
// file, its download keeps a curly quote in its name, and a file larger than a Worker RPC value is stored and served.
// From attachments.test.ts: attached files reach the model (text inline, the rest named) and show on the owner's
// message, and another kind of file is never read in. From deletion.test.ts: deleting the account leaves no object.
// Plus the knowledge files a bot reads with read_knowledge, and another account seeing none of it.
import { testServerUrl } from "@knightcode/bots-db/testing";
import { scopedDatabase } from "@knightcode/bots-db";
import { accountDataKey, importKek, open, seal } from "@knightcode/bots-core/vault";
import type { FileRef } from "@knightcode/bots-protocol";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

const base64 = (text: string | Uint8Array) => Buffer.from(typeof text === "string" ? new TextEncoder().encode(text) : text).toString("base64");

describe.skipIf(!testServerUrl)("files", () => {
	let harness: ApiHarness;
	let base = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		base = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const requests = async () =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; user: string; recent: string; system: string; tools: string[]; tool?: string }[] })
			.requests;

	it("stores files sealed and lists knowledge files per bot", async () => {
		const { client, bot } = await accountWithBot(base, "Brand");
		const ref = (await (await client.post("/api/files", { name: "brand.md", mime: "text/markdown", kind: "knowledge", botId: bot.id, data: base64("Use teal") })).json()) as FileRef;
		// What the bucket holds is sealed: the text is nowhere in it.
		const key = harness.storage.keys().find((candidate) => candidate.endsWith(ref.id))!;
		const stored = await harness.storage.get(key);
		const pieces: Uint8Array[] = [];
		for await (const piece of stored!) pieces.push(piece);
		expect(Buffer.concat(pieces).toString("latin1")).not.toContain("Use teal");
		const listed = (await (await client.post("/api/files/query", { botId: bot.id, kind: "knowledge" })).json()) as { files: FileRef[] };
		expect(listed.files.map((file) => file.name)).toEqual(["brand.md"]);
		// Only the account's own bots take files.
		const stranger = await accountWithBot(base, "Other");
		expect((await stranger.client.post("/api/files", { name: "x.md", mime: "text/markdown", kind: "knowledge", botId: bot.id, data: base64("x") })).status).toBe(404);
		expect(((await (await stranger.client.post("/api/files/query", {})).json()) as { files: FileRef[] }).files.some((file) => file.id === ref.id)).toBe(false);
		expect((await stranger.client.get(`/api/files/${ref.id}`)).status).toBe(404);
		expect((await stranger.client.get(`/api/files/${ref.id}/content`)).status).toBe(404);
	});

	it("pins a file, as the Library's menu does, and keeps a curly quote in the download's name", async () => {
		const { client } = await accountWithBot(base, "Library");
		const file = (await (await client.post("/api/files", { name: "Wikipedia’s History section.png", mime: "image/png", kind: "bot-output", data: base64("png") })).json()) as FileRef;
		expect(((await (await client.put(`/api/files/${file.id}/pin`, { pinned: true })).json()) as FileRef).pinned).toBe(true);
		const outputs = (await (await client.post("/api/files/query", { kind: "bot-output" })).json()) as { files: FileRef[] };
		expect(outputs.files.find((f) => f.id === file.id)?.pinned).toBe(true);
		expect(((await (await client.put(`/api/files/${file.id}/pin`, { pinned: false })).json()) as FileRef).pinned).toBeUndefined();
		// A caption's curly quote survives into the download name.
		const content = await client.get(`/api/files/${file.id}/content`);
		expect(content.headers.get("content-disposition")).toBe(
			`attachment; filename="Wikipedia_s History section.png"; filename*=UTF-8''Wikipedia%E2%80%99s%20History%20section.png`,
		);
		expect(await content.text()).toBe("png");
		const got = (await (await client.get(`/api/files/${file.id}`)).json()) as { file: FileRef; url: string };
		expect(got).toEqual({ file: expect.objectContaining({ id: file.id }), url: `/api/files/${file.id}/content` });
		// Deleted: gone from the list, the bucket and the download.
		expect((await client.delete(`/api/files/${file.id}`)).status).toBe(200);
		expect(((await (await client.post("/api/files/query", {})).json()) as { files: FileRef[] }).files).toEqual([]);
		expect(harness.storage.keys().some((key) => key.endsWith(file.id))).toBe(false);
		expect((await client.get(`/api/files/${file.id}/content`)).status).toBe(404);
	});

	it("refuses a request body over 100 MB before reading it", async () => {
		// Only the headers are sent: the server must answer from the declared length alone.
		const url = new URL("/api/files", base);
		const answer = await new Promise<string>((resolve, reject) => {
			const socket = connect(Number(url.port), url.hostname, () =>
				socket.write(`POST /api/files HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: ${101 * 1024 * 1024}\r\n\r\n{`),
			);
			let received = "";
			socket.on("data", (chunk) => {
				received += chunk.toString();
				if (received.includes("\r\n\r\n")) {
					socket.destroy();
					resolve(received);
				}
			});
			socket.on("error", reject);
		});
		expect(answer).toMatch(/^HTTP\/1\.1 413/);
	});

	it("stores and serves a file larger than a Worker RPC value may be (a whole-account export)", async () => {
		const { client } = await accountWithBot(base, "Big");
		const size = 33 * 1024 * 1024;
		const file = (await (await client.post("/api/files", { name: "big.json", kind: "bot-output", mime: "application/json", data: base64(new Uint8Array(size).fill(97)) })).json()) as FileRef;
		expect(file.size).toBe(size);
		const content = await client.get(`/api/files/${file.id}/content`);
		expect(content.status).toBe(200);
		expect((await content.arrayBuffer()).byteLength).toBe(size);
	}, 60_000);

	it("gives the model the attached files and shows them on the owner's message", async () => {
		const { client, bot } = await accountWithBot(base, "Attachments");
		const upload = async (name: string, mime: string, kind: string, text: string) =>
			(await (await client.post("/api/files", { name, mime, kind, botId: bot.id, data: base64(text) })).json()) as FileRef;
		const note = await upload("notes.txt", "text/plain", "attachment", "Door code 4242");
		const pdf = await upload("invoice.pdf", "application/pdf", "attachment", "%PDF-1.4");
		const output = await upload("made.txt", "text/plain", "bot-output", "not an upload");
		await harness.script(["Got them."], undefined, true);
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Read these", requestId: "r-attach", attachments: [note.id, pdf.id, output.id] });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: Got them.");
		const mine = socket.view(bot.id)!.entries.find((entry) => entry.kind === "message" && entry.role === "user");
		expect(mine).toMatchObject({ text: "Read these", attachments: [{ id: note.id, name: "notes.txt" }, { id: pdf.id, name: "invoice.pdf" }] });
		const sent = (await requests()).find((request) => request.user.includes("Read these"))!.user;
		expect(sent).toContain("Door code 4242");
		expect(sent).toContain("its contents cannot be read here");
		expect(sent).not.toContain("not an upload");
		socket.ws.close();
	}, 60_000);

	it("names a bot's knowledge files in its prompt and reads one with read_knowledge", async () => {
		const { client, bot } = await accountWithBot(base, "Scholar");
		await client.post("/api/files", { name: "style.md", mime: "text/markdown", kind: "knowledge", botId: bot.id, data: base64("Always sign off with Cheers.") });
		// The model loads the deferred reader through tool search, reads the file, then answers. Scripted for this bot by
		// name, so another bot's late request (its notes after a run) neither takes a reply nor counts as its own.
		await harness.script([], undefined, true);
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, {
			method: "POST",
			body: JSON.stringify({
				forBot: { Scholar: [{ tool: "tool_search", args: { query: "read_knowledge" } }, { tool: "read_knowledge", args: { name: "style.md" } }, "Done reading."] },
			}),
		});
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "How do you sign off?", requestId: "r-know" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: Done reading.");
		const seen = (await requests()).filter((request) => request.bot === "Scholar");
		expect(seen[0]!.system).toContain("Your knowledge files (read one with read_knowledge):\n- style.md");
		expect(seen.some((request) => request.tool?.includes("Always sign off with Cheers."))).toBe(true);
		socket.ws.close();
	}, 60_000);

	it("gives an account one data key, even when two transactions create it at once", async () => {
		const { accountId } = await accountWithBot(base, "Keys");
		const kek = await importKek("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
		const database = scopedDatabase(harness.processes[0]!.composition.database.pool);
		const create = () => database.account(accountId, (sql) => accountDataKey(sql, kek, accountId));
		const [a, b] = await Promise.all([create(), create()]);
		const sealed = await seal(a, new TextEncoder().encode("one key"), "r:1");
		expect(new TextDecoder().decode(await open(b, sealed, "r:1"))).toBe("one key");
		// A key-encryption key the account's key was not wrapped with opens nothing.
		const other = await importKek(Buffer.alloc(32, 1).toString("base64"));
		await expect(database.account(accountId, (sql) => accountDataKey(sql, other, accountId))).rejects.toThrow();
	});

	it("deletes every stored object with the account", async () => {
		const { client, accountId, bot } = await accountWithBot(base, "Doomed");
		await client.post("/api/files", { name: "notes.md", mime: "text/markdown", kind: "bot-output", botId: bot.id, data: base64("# Plan\nShip it.") });
		await harness.storage.put(`computers/${accountId}/00000001/workspace.tar`, new TextEncoder().encode("archive"));
		const deleted = await fetch(`${base}/__dev/delete`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ accountId }) });
		expect(await deleted.json()).toMatchObject({ bots: 1, r2Objects: 2 });
		for (const prefix of [`files/${accountId}/`, `computers/${accountId}/`]) expect(harness.storage.keys().filter((key) => key.startsWith(prefix))).toEqual([]);
	}, 60_000);
});
