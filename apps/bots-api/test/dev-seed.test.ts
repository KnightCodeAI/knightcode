// `/__dev/seed` (development and the browser tests only, against BOTS_TEST_DATABASE_URL): the fake's seed world loads
// into a fresh account, the API shows it as the fake does, and after the account is deleted the next account loads the
// same world (bot ids are global), as the real-backend browser suite does for every test.
import { testServerUrl } from "@knightcode/bots-db/testing";
import { defaultSeed, type FakeSeed } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiHarness, openApiHarness } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("dev seed", () => {
	let harness: ApiHarness;
	let base: string;

	beforeAll(async () => {
		harness = await openApiHarness();
		base = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	/** A fresh dev account: its session cookie and id. */
	async function devAccount(): Promise<{ cookie: string; accountId: string }> {
		const response = await fetch(`${base}/__dev/session`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ name: "Raghav" }) });
		const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
		return { cookie, accountId: ((await response.json()) as { accountId: string }).accountId };
	}
	const post = (cookie: string, path: string, body: unknown) =>
		fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
	const get = async <T>(cookie: string, path: string) => (await (await fetch(`${base}${path}`, { headers: { cookie } })).json()) as T;
	const read = async <T>(cookie: string, path: string, body: unknown = {}) => (await (await post(cookie, path, body)).json()) as T;

	it("loads the fake's world into the account, and loads it again for the next account once the first is deleted", async () => {
		const seed: FakeSeed = defaultSeed();
		for (let round = 0; round < 2; round++) {
			const { cookie, accountId } = await devAccount();
			const seeded = await post(cookie, "/__dev/seed", seed);
			expect(seeded.status, await seeded.clone().text()).toBe(200);
			expect(await seeded.json()).toEqual({ bots: seed.bots.length });
			type Listed = { bots: { id: string; name: string }[]; groups: { id: string }[]; sections: { id: string }[] };
			const listed = await read<Listed>(cookie, "/api/bots/query");
			const archived = await read<Listed>(cookie, "/api/bots/query", { archived: true });
			expect(listed.bots.map((bot) => bot.id).sort()).toEqual(seed.bots.filter((bot) => !bot.archived).map((bot) => bot.id).sort());
			expect(archived.bots.map((bot) => bot.id).sort()).toEqual(seed.bots.filter((bot) => bot.archived).map((bot) => bot.id).sort());
			expect(listed.groups.map((group) => group.id).sort()).toEqual(seed.groups.map((group) => group.id).sort());
			expect(listed.sections.map((section) => section.id)).toEqual(seed.sections.map((section) => section.id));
			expect((await get<{ handle?: string }>(cookie, "/api/account")).handle).toBeTruthy();
			const pages = await read<{ pages: { id: string }[] }>(cookie, "/api/pages");
			expect(pages.pages.map((page) => page.id).sort()).toEqual(seed.pages.map((page) => page.id).sort());
			const pending = seed.approvals.filter((approval) => approval.state === "pending").length;
			expect((await read<{ approvals: unknown[] }>(cookie, "/api/approvals")).approvals).toHaveLength(pending);
			const deleted = await post(cookie, "/__dev/delete", { accountId });
			expect(deleted.status, await deleted.clone().text()).toBe(200);
		}
	}, 120_000);

	it("refuses a seed without a session", async () => {
		expect((await post("", "/__dev/seed", defaultSeed())).status).toBe(401);
	});
});
