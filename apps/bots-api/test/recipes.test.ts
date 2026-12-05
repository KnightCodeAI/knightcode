// Recipes and exports on Node (node-runtime.md section 11.17), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL): a bot exported as a recipe and imported again with the ticked parts, duplicated under a free
// name, an earlier version of its instructions restored, the template gallery, and the whole account exported into the
// file store. From the Worker's recipes.test.ts (its gallery case) and api.test.ts (its duplicate case), with export,
// import and restore driven through their routes.
import { NotesStore } from "@knightcode/bots-core/memory";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot, Recipe, Routine, Skill } from "@knightcode/bots-protocol";
import { TEMPLATES } from "@knightcode/bots-ui/templates";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness } from "./support/api-harness.ts";
import { testPasskey } from "./support/passkey.ts";
import { spendChallenge } from "@knightcode/bots-core/payments";

describe.skipIf(!testServerUrl)("recipes and exports", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};

	it("exports a bot as a recipe and imports it into a new bot with only the ticked parts", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Researcher");
		await client.patch(`/api/bots/${bot.id}`, { instructions: "Find and summarize sources." });
		await scopedDatabase(pool).account(accountId, (sql) =>
			new NotesStore(sql, accountId, bot.id).write({ name: "job", description: "job", body: "The owner is a nurse in Leeds.", type: "fact" }),
		);
		await json(await client.post("/api/skills", { botId: bot.id, name: "Cite sources", description: "Always cite", content: "1. Link every claim." }));
		await json(await client.post("/api/routines", { botId: bot.id, name: "Weekly digest", prompt: "Summarize the week.", triggers: [], grant: { actions: [], targets: [], limits: {} }, active: false }));
		const recipe = await json<Recipe>(await client.get(`/api/bots/${bot.id}/recipe`));
		expect(recipe.profile).toMatchObject({ name: "Researcher", description: "Find and summarize sources." });
		expect(recipe.memory.map((item) => item.content)).toEqual(["The owner is a nurse in Leeds."]);
		expect(recipe.skills.map((skill) => skill.name)).toEqual(["Cite sources"]);
		expect(recipe.routines.map((routine) => routine.content)).toEqual(["Summarize the week."]);

		const imported = await json<{ bot: Bot; unmatchedPlugins: string[] }>(
			await client.post("/api/import", {
				recipe: { ...recipe, profile: { ...recipe.profile, name: "Researcher Two" }, plugins: [{ name: "Nowhere App", pluginId: "nowhere" }] },
				origin: "other",
				memory: [0],
				sharedMemory: [],
				skills: [0],
				routines: [],
				plugins: [0],
				runSetup: false,
			}),
		);
		expect(imported.bot).toMatchObject({ name: "Researcher Two", instructions: "Find and summarize sources." });
		expect(imported.unmatchedPlugins).toEqual(["Nowhere App"]);
		// Another person's memory arrives marked as outside text; the routine left unticked does not arrive.
		const notes = await scopedDatabase(pool).account(accountId, (sql) => new NotesStore(sql, accountId, imported.bot.id).list());
		expect(notes.map((note) => [note.body, note.outside])).toEqual([["The owner is a nurse in Leeds.", true]]);
		const routines = await json<{ routines: Routine[] }>(await client.post("/api/routines/query", { botId: imported.bot.id }));
		expect(routines.routines).toEqual([]);
		const skills = await json<{ skills: Skill[] }>(await client.post("/api/skills/query", { scope: "user" }));
		expect(skills.skills.map((skill) => skill.name)).toContain("Cite sources");
	}, 60_000);

	it("keeps a routine's schedule another assistant gave, paused, and drops one it cannot run on", async () => {
		const { client } = await accountWithBot(front, "Mover");
		const routine = (name: string, schedule?: { cron: string; timeZone: string }) => ({ name, slug: name, description: "when", content: `Do ${name}.`, ...(schedule ? { schedule } : {}) });
		const imported = await json<{ bot: Bot }>(
			await client.post("/api/import", {
				recipe: {
					profile: { name: "Moved", description: "Moved here." },
					memory: [],
					skills: [],
					routines: [routine("morning", { cron: "0 8 * * 1-5", timeZone: "Asia/Kolkata" }), routine("broken", { cron: "every morning", timeZone: "Asia/Kolkata" }), routine("plain")],
					plugins: [],
				},
				origin: "self",
				memory: [],
				sharedMemory: [],
				skills: [],
				routines: [0, 1, 2],
				plugins: [],
				runSetup: false,
			}),
		);
		const routines = (await json<{ routines: Routine[] }>(await client.post("/api/routines/query", { botId: imported.bot.id }))).routines;
		const byName = Object.fromEntries(routines.map((item) => [item.name, item]));
		expect(byName.morning).toMatchObject({ active: false, triggers: [{ kind: "schedule", cron: "0 8 * * 1-5", timeZone: "Asia/Kolkata" }] });
		expect(byName.broken?.triggers).toEqual([]);
		expect(byName.plain?.triggers).toEqual([]);
	}, 60_000);

	it("shares a group's team file at a link another account adds from, refreshes it, and stops it", async () => {
		const { client, bot: lead } = await accountWithBot(front, "Lead");
		const helper = await json<Bot>(await client.post("/api/bots", { name: "Aide" }));
		const group = await json<{ id: string }>(await client.post("/api/groups", { name: "Studio", memberIds: [lead.id, helper.id], leadId: lead.id }));
		expect(await json(await client.get(`/api/groups/${group.id}/team/link`))).toEqual({});
		const { url } = await json<{ url: string }>(await client.post(`/api/groups/${group.id}/team/link`, {}));
		expect(url).toMatch(/\/t\/[A-Za-z0-9_-]{16,64}$/);
		// Anyone with the link reads the file (no sign-in); the same link after sharing again.
		const path = new URL(url).pathname;
		const served = await fetch(`${front}${path}`);
		expect(served.status).toBe(200);
		expect(((await served.json()) as { name: string; bots: unknown[] }).bots).toHaveLength(2);
		expect((await json<{ url: string }>(await client.post(`/api/groups/${group.id}/team/link`, {}))).url).toBe(url);
		// Another account reads it through its own server and adds it.
		const other = await accountWithBot(front, "Visitor");
		const { team } = await json<{ team: { name: string; bots: unknown[] } }>(await other.client.post("/api/teams/link", { url }));
		expect(team.name).toBe("Studio");
		const added = await json<{ bots: Bot[] }>(await other.client.post("/api/teams/import", { team, bots: [0, 1] }));
		expect(added.bots.map((bot) => bot.name).sort()).toEqual(["Aide", "Lead"]);
		// Stopped: the link no longer works, and nothing else is reachable.
		expect((await client.delete(`/api/groups/${group.id}/team/link`)).status).toBe(200);
		expect((await fetch(`${front}${path}`)).status).toBe(404);
		expect((await other.client.post("/api/teams/link", { url })).status).toBe(404);
		expect((await other.client.post("/api/teams/link", { url: "http://127.0.0.1:9/t/x" })).status).toBe(400);
	}, 60_000);

	it("saves a group and its bots as a team file without memory or secrets, and adds it to another account", async () => {
		const { client, accountId, bot: writer } = await accountWithBot(front, "Writer");
		const editor = await json<Bot>(await client.post("/api/bots", { name: "Editor" }));
		await client.patch(`/api/bots/${writer.id}`, { purpose: "drafts posts", instructions: "Draft posts. The API key is sk-live-abcdefghijklmnopqrstuvwxyz123456." });
		await scopedDatabase(pool).account(accountId, (sql) =>
			new NotesStore(sql, accountId, writer.id).write({ name: "home", description: "home", body: "The owner lives in Leeds.", type: "fact" }),
		);
		await json(await client.post("/api/skills", { botId: writer.id, name: "House style", description: "Use when drafting", content: "1. Short sentences." }));
		await json(await client.post("/api/routines", { botId: editor.id, name: "Morning edit", prompt: "Edit the drafts.", triggers: [{ kind: "schedule", cron: "0 9 * * 1-5", timeZone: "Europe/London" }], grant: { actions: [], targets: [], limits: {} }, active: true }));
		const group = await json<{ id: string }>(await client.post("/api/groups", { name: "Desk", memberIds: [writer.id, editor.id], leadId: writer.id }));
		const { team, replaced } = await json<{ team: { bots: { key: string; purpose?: string; recipe: Recipe }[]; groups: { name: string; members: string[]; lead: string }[] }; replaced: number }>(
			await client.get(`/api/groups/${group.id}/team`),
		);
		expect(replaced).toBe(1);
		const [w, e] = team.bots;
		expect(w!.purpose).toBe("drafts posts");
		expect(w!.recipe.profile.description).not.toContain("sk-live-abcdefghijklmnopqrstuvwxyz123456");
		expect(w!.recipe.memory).toEqual([]);
		expect(w!.recipe.skills.map((skill) => skill.name)).toEqual(["House style"]);
		expect(e!.recipe.routines).toEqual([expect.objectContaining({ name: "Morning edit", schedule: { cron: "0 9 * * 1-5", timeZone: "Europe/London" } })]);
		expect(team.groups).toEqual([{ name: "Desk", members: [w!.key, e!.key], lead: w!.key }]);
		// Another account adds it: both bots, the group with its lead, the skill as the bot's own, the routine paused.
		const other = await accountWithBot(front, "Someone");
		const added = await json<{ bots: Bot[]; groups: { name: string; memberIds: string[]; leadId: string }[] }>(
			await other.client.post("/api/teams/import", { team, bots: [0, 1] }),
		);
		const [newWriter, newEditor] = added.bots;
		expect(added.bots.map((bot) => [bot.name, bot.purpose])).toEqual([["Writer", "drafts posts"], ["Editor", ""]]);
		expect(added.groups).toEqual([expect.objectContaining({ name: "Desk", memberIds: [newWriter!.id, newEditor!.id], leadId: newWriter!.id })]);
		const skills = await json<{ skills: Skill[] }>(await other.client.post("/api/skills/query", {}));
		expect(skills.skills.find((skill) => skill.name === "House style")).toMatchObject({ scope: "bot", botId: newWriter!.id });
		const routines = await json<{ routines: Routine[] }>(await other.client.post("/api/routines/query", { botId: newEditor!.id }));
		expect(routines.routines).toEqual([expect.objectContaining({ name: "Morning edit", active: false, triggers: [{ kind: "schedule", cron: "0 9 * * 1-5", timeZone: "Europe/London" }] })]);
		// Added again with one bot ticked: it takes the next free name, and the group, missing a bot, is not made.
		const again = await json<{ bots: Bot[]; groups: unknown[] }>(await other.client.post("/api/teams/import", { team, bots: [0] }));
		expect(again.bots.map((bot) => bot.name)).toEqual(["Writer 2"]);
		expect(again.groups).toEqual([]);
	}, 60_000);

	it("duplicates a bot under the next free name, and restores an earlier version of its instructions", async () => {
		const { client, bot } = await accountWithBot(front, "scout");
		expect((await json<Bot>(await client.post(`/api/bots/${bot.id}/duplicate`, {}))).name).toBe("scout copy");
		expect((await json<Bot>(await client.post(`/api/bots/${bot.id}/duplicate`, {}))).name).toBe("scout copy 2");
		await client.patch(`/api/bots/${bot.id}`, { instructions: "First." });
		await client.patch(`/api/bots/${bot.id}`, { instructions: "Second." });
		const versions = await json<{ versions: { version: number; text: string }[] }>(await client.get(`/api/bots/${bot.id}/instructions`));
		const first = versions.versions.find((version) => version.text === "First.")!;
		const restored = await json<Bot>(await client.post(`/api/bots/${bot.id}/instructions/restore`, { version: first.version }));
		expect(restored.instructions).toBe("First.");
		expect((await client.post(`/api/bots/${bot.id}/instructions/restore`, { version: 999 })).status).toBe(404);
	}, 60_000);

	it("serves the interface's own template gallery", async () => {
		const { client } = await accountWithBot(front, "Galler");
		const templates = (await json<{ templates: unknown[] }>(await client.get("/api/templates"))).templates;
		expect(templates).toEqual(TEMPLATES);
		expect(templates.length).toBeGreaterThanOrEqual(42);
		// Templates carry no files, credentials or memory.
		expect(JSON.stringify(templates)).not.toMatch(/"memory"|"credentials"|"files"/);
	});

	it("exports the whole account into a file: chats, notes, recipes, files and skills", async () => {
		const { client, bot } = await accountWithBot(front, "Exporter");
		await json(await client.post("/api/skills", { name: "Owner skill", description: "Mine", content: "Do it." }));
		const { fileId } = await json<{ fileId: string }>(await client.post("/api/account/export", {}));
		const body = await (await client.get(`/api/files/${fileId}/content`)).text();
		const data = JSON.parse(body) as { recipes: Recipe[]; notes: { botId: string }[]; skills: { name: string }[]; chats: { botId: string }[]; files: unknown[] };
		expect(data.recipes.map((recipe) => recipe.profile.name)).toContain("Exporter");
		expect(data.notes.map((entry) => entry.botId)).toContain(bot.id);
		expect(data.chats.map((entry) => entry.botId)).toContain(bot.id);
		expect(data.skills.map((skill) => skill.name)).toContain("Owner skill");
		expect(Array.isArray(data.files)).toBe(true);
	}, 60_000);

	it("logs an export in the security log and leaves earlier exports out of the next", async () => {
		const { client } = await accountWithBot(front, "Repeater");
		await json(await client.post("/api/files", { name: "notes.txt", mime: "text/plain", kind: "attachment", data: Buffer.from("keep me").toString("base64") }));
		const exportOf = async () => {
			const { fileId } = await json<{ fileId: string }>(await client.post("/api/account/export", {}));
			return JSON.parse(await (await client.get(`/api/files/${fileId}/content`)).text()) as { files: { ref: { name: string } }[] };
		};
		await exportOf();
		const second = await exportOf();
		expect(second.files.map((file) => file.ref.name)).toEqual(["notes.txt"]);
		const events = (await json<{ events: { text: string }[] }>(await client.get("/api/security-events"))).events.map((event) => event.text);
		expect(events.filter((text) => text === "Exported the account's data")).toHaveLength(2);
	}, 60_000);
	it("asks an account with a passkey to confirm its export with it, over a challenge used once", async () => {
		const made = await accountWithBot(front, "Confirmer");
		const { client } = made;
		// Without a passkey there is nothing to confirm with: the export goes ahead.
		expect((await client.post("/api/account/export/challenge", {})).ok).toBe(true);
		expect(await (await client.post("/api/account/export/challenge", {})).json()).toEqual({});
		const passkey = await testPasskey();
		await harness.database.query("INSERT INTO passkeys (id, account_id, public_key, counter, created_at) VALUES ($1, $2, $3, 0, $4)", [passkey.id, made.accountId, Buffer.from(passkey.publicKey), Date.now()]);
		// Now it asks.
		expect((await client.post("/api/account/export", {})).status).toBe(403);
		const { challenge } = (await (await client.post("/api/account/export/challenge", {})).json()) as { challenge: string };
		expect(challenge).toMatch(/^export:/);
		// Signed on another site: refused, and that challenge is used up.
		expect((await client.post("/api/account/export", { passkey: await passkey.assert(spendChallenge(challenge), "https://phish.example") })).status).toBe(403);
		const fresh = ((await (await client.post("/api/account/export/challenge", {})).json()) as { challenge: string }).challenge;
		const assertion = await passkey.assert(spendChallenge(fresh), harness.origin);
		const done = await client.post("/api/account/export", { passkey: assertion });
		expect(done.status).toBe(200);
		expect(((await done.json()) as { fileId: string }).fileId).toBeTruthy();
		// The same assertion again is a replay.
		expect((await client.post("/api/account/export", { passkey: assertion })).status).toBe(403);
	}, 60_000);
});
