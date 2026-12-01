import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type BotsCommandIo, runBotsCommand } from "../src/cli/bots-command.ts";

/** A fake Bots server: each request answered by `answer`, every request kept. */
function io(
	answer: (method: string, path: string, body: unknown) => { status?: number; json: unknown },
	env: Record<string, string> = {},
) {
	const out: string[] = [];
	const err: string[] = [];
	const requests: { method: string; url: string; auth: string | null; body: unknown }[] = [];
	const value: BotsCommandIo = {
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		env,
		file: join(mkdtempSync(join(tmpdir(), "kc-bots-")), "bots.json"),
		readStdin: async () => "work from stdin\n",
		fetch: (async (url: string, init: RequestInit) => {
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ method: init.method ?? "GET", url, auth: new Headers(init.headers).get("authorization"), body });
			const parsed = new URL(url);
			const reply = answer(init.method ?? "GET", parsed.pathname + parsed.search, body);
			return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
		}) as typeof fetch,
	};
	return { io: value, out, err, requests };
}

const work = (status: string, extra: Record<string, unknown> = {}) => ({
	id: "work_1",
	botId: "b1",
	status,
	progress: [],
	chat: "https://x/bots/b1",
	...extra,
});

describe("knightcode bots", () => {
	it("logs in with a key after checking it, and later commands use it", async () => {
		const t = io(() => ({
			json: { bots: [{ id: "b1", name: "Smoke", purpose: "Tests", status: "idle", paused: false }] },
		}));
		expect(await runBotsCommand(["login", "kcb_secret", "--url", "https://staging.example/"], t.io)).toBe(0);
		expect(t.out.at(-1)).toBe("Signed in to https://staging.example. This key reaches 1 bot.");
		expect(JSON.parse(readFileSync(t.io.file, "utf8"))).toEqual({ url: "https://staging.example", key: "kcb_secret" });
		expect(await runBotsCommand(["list"], t.io)).toBe(0);
		expect(t.out.at(-1)).toBe("Smoke  idle  Tests");
		expect(t.requests.at(-1)).toMatchObject({ url: "https://staging.example/v1/bots", auth: "Bearer kcb_secret" });
	});

	it("runs work and waits until the bot answers, printing its progress", async () => {
		let reads = 0;
		const t = io(
			(method) =>
				method === "POST"
					? { status: 201, json: { work: work("working", { progress: ["Reading mail"] }) } }
					: {
							json: {
								work:
									++reads < 2
										? work("working", { progress: ["Reading mail", "Writing"] })
										: work("done", { reply: "All quiet.", progress: ["Reading mail", "Writing"] }),
							},
						},
			{ KNIGHTCODE_BOTS_KEY: "kcb_env", KNIGHTCODE_BOTS_URL: "https://b.example" },
		);
		expect(await runBotsCommand(["run", "Smoke", "Check", "my", "mail", "--wait"], t.io)).toBe(0);
		expect(t.requests[0]).toMatchObject({
			method: "POST",
			url: "https://b.example/v1/bots/Smoke/work",
			body: { text: "Check my mail", wait: 120 },
		});
		expect(t.err).toEqual(["… Reading mail", "… Writing"]);
		expect(t.out).toEqual(["All quiet."]);
	});

	it("says when the work waits on the owner, with exit code 3, and reads work from stdin", async () => {
		const t = io(() => ({ status: 201, json: { work: work("waiting", { note: "Email dana@example.com" }) } }), {
			KNIGHTCODE_BOTS_KEY: "kcb_env",
		});
		expect(await runBotsCommand(["run", "Smoke", "-", "--wait", "30"], t.io)).toBe(3);
		expect(t.requests[0]!.body).toEqual({ text: "work from stdin", wait: 30 });
		expect(t.err[0]).toBe("Waiting on you: Email dana@example.com\nThen: knightcode bots work work_1 --wait");
	});

	it("explains a server refusal and a missing key", async () => {
		const t = io(() => ({ status: 403, json: { error: "read_only_key", message: "This key only reads." } }), {
			KNIGHTCODE_BOTS_KEY: "kcb_env",
		});
		expect(await runBotsCommand(["run", "Smoke", "go"], t.io)).toBe(1);
		expect(t.err).toEqual(["This key only reads."]);
		const none = io(() => ({ json: {} }));
		expect(await runBotsCommand(["list"], none.io)).toBe(1);
		expect(none.err[0]).toMatch(/^Not signed in/);
		expect(await runBotsCommand(["login", "not-a-key"], none.io)).toBe(1);
	});
});
