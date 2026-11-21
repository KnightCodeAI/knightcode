// Website sign-ins across replicas (node-runtime.md 4.1), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL). Two "processes" each have their own pool and fanout over one database: the login runs in
// the one the page's begin reached, and the page's later poll, pasted code and cancel may land on either.
import type { AuthInteraction } from "@knightcode/ai";
import { openFanout, type Fanout } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { webSignIns, type WebSignIns } from "../src/vault/sign-ins.ts";

describe.skipIf(!testServerUrl)("website sign-ins across replicas", () => {
	let database: TestDatabase;
	const opened: { pool: pg.Pool; fanout: Fanout; signIns: WebSignIns }[] = [];
	let accountId = "";

	const replica = async () => {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		const signIns = webSignIns(pool, fanout);
		opened.push({ pool, fanout, signIns });
		return signIns;
	};

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		accountId = `acct-${crypto.randomUUID().slice(0, 8)}`;
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [accountId]);
		await owner.end();
	}, 120_000);

	afterAll(async () => {
		for (const { pool, fanout, signIns } of opened) {
			signIns.close();
			await fanout.close();
			await pool.end();
		}
		await database?.drop();
	});

	it("finishes a login on the replica running it when the code is pasted on another, and every replica reads it", async () => {
		const [a, b] = [await replica(), await replica()];
		let pasted = "";
		const login = async (interaction: AuthInteraction) => {
			interaction.notify({ type: "auth_url", url: "https://example.com/authorize" });
			pasted = await interaction.prompt({ type: "manual_code", message: "Paste it" });
		};
		expect(await a.begin(accountId, "anthropic", login)).toMatchObject({
			status: "waiting",
			url: "https://example.com/authorize",
		});
		// The poll lands on the other replica: it reads the state the running one stored.
		await vi.waitFor(async () =>
			expect(await b.read(accountId, "anthropic")).toMatchObject({
				needsCode: true,
				url: "https://example.com/authorize",
			}),
		);
		expect(await b.answer(accountId, "anthropic", "the-code")).toMatchObject({ needsCode: false });
		await vi.waitFor(async () => expect(await b.read(accountId, "anthropic")).toMatchObject({ status: "connected" }));
		expect(pasted).toBe("the-code");
		expect(await a.read(accountId, "anthropic")).toMatchObject({ status: "connected" });
	});

	it("stops a login when another replica cancels it or begins it again", async () => {
		const [a, b] = [await replica(), await replica()];
		const waiting = (stopped: string[]) => (interaction: AuthInteraction) =>
			new Promise((_, reject) => {
				interaction.notify({ type: "device_code", userCode: "AB-CD", verificationUri: "https://example.com/device" });
				interaction.signal?.addEventListener("abort", () => {
					stopped.push("stopped");
					reject(interaction.signal?.reason);
				});
			});
		const first: string[] = [];
		expect(await a.begin(accountId, "xai", waiting(first))).toMatchObject({ code: "AB-CD" });
		await b.cancel(accountId, "xai");
		await vi.waitFor(() => expect(first).toEqual(["stopped"]));
		expect(await a.read(accountId, "xai")).toEqual({ status: "idle" });
		expect(await b.read(accountId, "xai")).toEqual({ status: "idle" });

		// A new begin elsewhere replaces the running one: the old login stops, the new one is what everyone reads.
		const second: string[] = [];
		await a.begin(accountId, "xai", waiting(second));
		const third: string[] = [];
		expect(await b.begin(accountId, "xai", waiting(third))).toMatchObject({ code: "AB-CD", status: "waiting" });
		await vi.waitFor(() => expect(second).toEqual(["stopped"]));
		expect(third).toEqual([]);
		expect(await a.read(accountId, "xai")).toMatchObject({ status: "waiting", code: "AB-CD" });
		await b.cancel(accountId, "xai");
		await vi.waitFor(() => expect(third).toEqual(["stopped"]));
	});
});
