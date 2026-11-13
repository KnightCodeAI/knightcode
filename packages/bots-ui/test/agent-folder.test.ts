// Importing another agent app's folder or zip, read on the device.
import { parseRecipe } from "@knightcode/bots-protocol";
import { expect, it } from "vitest";
import {
	frontmatter,
	isEmptyImport,
	memoryEntries,
	readZip,
	recipeFromFiles,
	wanted,
} from "../src/bot/agent-folder.ts";

const openclaw = new Map<string, string>([
	["workspace/IDENTITY.md", "# IDENTITY.md\n\n- **Name:** Pixel\n- **Emoji:** 🦊\n"],
	["workspace/SOUL.md", "Be direct. No filler."],
	["workspace/AGENTS.md", "Read SOUL.md first. Keep notes in memory/."],
	["workspace/USER.md", "# USER.md\n\n- **Name:** Ada\n- Prefers short answers\n"],
	[
		"workspace/MEMORY.md",
		"# MEMORY.md\n\n## Projects\n\n- Ships the newsletter on Fridays\n- Uses Linear\n  for bugs\n\nLikes dark roast coffee.\n",
	],
	["workspace/memory/2026-03-01.md", "Talked about the launch."],
	["workspace/memory/2026-03-02.md", "Fixed the cron job."],
	["workspace/HEARTBEAT.md", "# HEARTBEAT.md\n<!-- keep small -->\nCheck the inbox for anything urgent.\n"],
	[
		"workspace/skills/weekly-report/SKILL.md",
		'---\nname: Weekly Report\ndescription: "Write the weekly report"\n---\n\n1. Collect the numbers.\n2. Write it up.\n',
	],
	["workspace/skills/empty/SKILL.md", "---\nname: empty\n---\n"],
	[
		"cron/jobs.json",
		JSON.stringify({
			version: 1,
			jobs: [
				{
					id: "a",
					name: "Morning brief",
					enabled: true,
					schedule: { kind: "cron", expr: "0 8 * * *", tz: "Asia/Kolkata" },
					payload: { kind: "agentTurn", message: "Give me the morning brief." },
				},
				{
					id: "b",
					enabled: false,
					schedule: { kind: "every", everyMs: 1_800_000 },
					payload: { kind: "systemEvent", text: "Check the queue" },
				},
				{ id: "c", name: "No prompt" },
			],
		}),
	],
]);

it("reads only the agent's own files, never settings or secrets", () => {
	expect(
		[
			"workspace/SOUL.md",
			"memories/USER.md",
			"memory/2026-01-01.md",
			"skills/a/b/SKILL.md",
			".openclaw/cron/jobs.json",
		].every(wanted),
	).toBe(true);
	expect(
		[
			".env",
			"config.yaml",
			"openclaw.json",
			"auth.json",
			"credentials/token.json",
			"skills/a/run.sh",
			"jobs.json",
			"node_modules/x/SKILL.md",
			"notes.md",
			"sessions/1.jsonl",
		].some(wanted),
	).toBe(false);
});

it("turns an OpenClaw folder into a recipe the preview accepts", () => {
	const found = recipeFromFiles(openclaw, [...openclaw.keys(), "openclaw.json", ".env"], ".openclaw");
	expect(found.source).toBe("OpenClaw");
	const recipe = parseRecipe(found.recipe);
	expect(recipe.profile.name).toBe("Pixel");
	expect(recipe.profile.description).toBe(
		"## IDENTITY\n\n# IDENTITY.md\n\n- **Name:** Pixel\n- **Emoji:** 🦊\n\n## SOUL\n\nBe direct. No filler.\n\n## AGENTS\n\nRead SOUL.md first. Keep notes in memory/.",
	);
	expect(recipe.memory).toEqual([
		{ kind: "profile", content: "**Name:** Ada" },
		{ kind: "profile", content: "Prefers short answers" },
		{ kind: "profile", content: "Projects: Ships the newsletter on Fridays" },
		{ kind: "profile", content: "Projects: Uses Linear for bugs" },
		{ kind: "profile", content: "Projects: Likes dark roast coffee." },
		{ kind: "log", createdAt: "2026-03-02T00:00:00.000Z", content: "Fixed the cron job." },
		{ kind: "log", createdAt: "2026-03-01T00:00:00.000Z", content: "Talked about the launch." },
	]);
	expect(recipe.skills).toEqual([
		{
			name: "weekly-report",
			description: "Write the weekly report",
			content: "1. Collect the numbers.\n2. Write it up.",
		},
	]);
	expect(recipe.routines).toEqual([
		{
			name: "Morning brief",
			slug: "morning-brief",
			description: "Schedule: 0 8 * * * (Asia/Kolkata)",
			content: "Give me the morning brief.",
		},
		{
			name: "Check the queue",
			slug: "check-the-queue",
			description: "Every 30 minutes. It was switched off.",
			content: "Check the queue",
		},
		{
			name: "Heartbeat check",
			slug: "heartbeat-check",
			description: "It ran on a timer every so often. Set a schedule here.",
			content: "Check the inbox for anything urgent.",
		},
	]);
	expect(found.checklist[0]).toBe(
		"Routines come without their schedules. After creating the bot, give each of the 3 a schedule.",
	);
	expect(found.checklist.at(-1)).toBe("Settings and secret files (.env, keys, sign-ins) were not read.");
	expect(isEmptyImport(found)).toBe(false);
});

it("reads a Hermes folder: its soul, memory entries split at their marks, nested skills and jobs", () => {
	const files = new Map<string, string>([
		["SOUL.md", "You are Hermes, a careful assistant."],
		["memories/MEMORY.md", "Deploys go out on Tuesdays\n§\nThe staging box is called\nfalcon\n§\n"],
		["memories/USER.md", "Name is Ada\n§\nWorks in IST"],
		["skills/devops/deploy/SKILL.md", "---\nname: deploy\ndescription: Ship a release\n---\nRun the pipeline."],
		[
			"cron/jobs.json",
			JSON.stringify([{ name: "Digest", prompt: "Summarise the day", schedule: "every day at 18:00" }]),
		],
	]);
	const found = recipeFromFiles(files, [...files.keys(), "config.yaml", ".env"], ".hermes");
	expect(found.source).toBe("Hermes");
	expect(found.recipe.profile).toEqual({
		name: "hermes",
		description: "## SOUL\n\nYou are Hermes, a careful assistant.",
	});
	expect(found.recipe.memory.map((entry) => entry.content)).toEqual([
		"Name is Ada",
		"Works in IST",
		"Deploys go out on Tuesdays",
		"The staging box is called falcon",
	]);
	expect(found.recipe.skills).toEqual([
		{ name: "deploy", description: "Ship a release", content: "Run the pipeline." },
	]);
	expect(found.recipe.routines).toEqual([
		{ name: "Digest", slug: "digest", description: "Schedule: every day at 18:00", content: "Summarise the day" },
	]);
});

it("says a folder with nothing in it is empty, and leaves an unfilled name template alone", () => {
	expect(isEmptyImport(recipeFromFiles(new Map(), ["photo.png"], "Pictures"))).toBe(true);
	const template = recipeFromFiles(
		new Map([["IDENTITY.md", "- **Name:** _(pick something you like)_\n"]]),
		undefined,
		"workspace",
	);
	expect(template.recipe.profile.name).toBe("workspace");
	expect(memoryEntries("# Title\n\n- \n- ok then\n")).toEqual(["ok then"]);
	expect(frontmatter("no marks")).toEqual({ fields: {}, body: "no marks" });
});

/** A small zip: each entry stored or deflated, as zip tools write them. */
async function zip(entries: [path: string, content: string, deflate: boolean][]): Promise<Uint8Array> {
	const encoder = new TextEncoder();
	const parts: Uint8Array[] = [];
	const directory: Uint8Array[] = [];
	let offset = 0;
	for (const [path, content, deflate] of entries) {
		const name = encoder.encode(path);
		const plain = encoder.encode(content);
		const data = deflate
			? new Uint8Array(
					await new Response(
						new Blob([plain]).stream().pipeThrough(new CompressionStream("deflate-raw")),
					).arrayBuffer(),
				)
			: plain;
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(8, deflate ? 8 : 0, true);
		local.setUint32(18, data.length, true);
		local.setUint32(22, plain.length, true);
		local.setUint16(26, name.length, true);
		const central = new DataView(new ArrayBuffer(46));
		central.setUint32(0, 0x02014b50, true);
		central.setUint16(10, deflate ? 8 : 0, true);
		central.setUint32(20, data.length, true);
		central.setUint32(24, plain.length, true);
		central.setUint16(28, name.length, true);
		central.setUint32(42, offset, true);
		parts.push(new Uint8Array(local.buffer), name, data);
		directory.push(new Uint8Array(central.buffer), name);
		offset += 30 + name.length + data.length;
	}
	const size = directory.reduce((sum, part) => sum + part.length, 0);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, entries.length, true);
	end.setUint16(10, entries.length, true);
	end.setUint32(12, size, true);
	end.setUint32(16, offset, true);
	const all = [...parts, ...directory, new Uint8Array(end.buffer)];
	const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of all) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

it("reads the same files from a zip, stored or deflated, and nothing else in it", async () => {
	const bytes = await zip([
		["agent/", "", false],
		["agent/SOUL.md", "Be kind. ".repeat(50), true],
		["agent/memories/MEMORY.md", "One fact", false],
		["agent/.env", "OPENAI_API_KEY=sk-not-read", true],
	]);
	const read = await readZip(bytes, "backup.zip");
	expect(read.name).toBe("agent");
	expect([...read.files.keys()]).toEqual(["agent/SOUL.md", "agent/memories/MEMORY.md"]);
	expect(read.paths).toContain("agent/.env");
	expect(read.files.get("agent/SOUL.md")).toBe("Be kind. ".repeat(50));
	const found = recipeFromFiles(read.files, read.paths, read.name);
	expect(found.source).toBe("Hermes");
	expect(JSON.stringify(found.recipe)).not.toContain("sk-not-read");
	await expect(readZip(new TextEncoder().encode("not a zip at all, just some text"))).rejects.toThrow(
		"This is not a zip file.",
	);
});

it("brings a skill's files with it, never its hidden or secret ones", async () => {
	const bytes = await zip([
		["agent/SOUL.md", "Be kind.", false],
		[
			"agent/skills/report/SKILL.md",
			"---\nname: report\ndescription: >\n  Write the\n  weekly report\n---\nRun scripts/build.py.",
			true,
		],
		["agent/skills/report/scripts/build.py", "print('report')", true],
		["agent/skills/report/references/style.md", "# Style", false],
		["agent/skills/report/.env", "TOKEN=not-read", false],
		["agent/skills/report/api-token.txt", "not-read-either", false],
		["agent/notes/todo.txt", "outside any skill", false],
	]);
	const read = await readZip(bytes, "backup.zip");
	expect([...read.skillFiles.keys()].sort()).toEqual([
		"agent/skills/report/references/style.md",
		"agent/skills/report/scripts/build.py",
	]);
	const found = recipeFromFiles(read.files, read.paths, read.name, read.skillFiles);
	expect(found.recipe.skills).toEqual([
		{
			name: "report",
			description: "Write the weekly report",
			content: "Run scripts/build.py.",
			files: [
				{ path: "references/style.md", content: "# Style" },
				{ path: "scripts/build.py", content: "print('report')" },
			],
		},
	]);
	expect(found.checklist).toContain(
		"1 skill comes with its files (references, scripts, assets). A bot runs a script only on its computer.",
	);
	expect(JSON.stringify(found.recipe)).not.toMatch(/not-read/);
	// The recipe still parses as the Worker reads it.
	expect(parseRecipe(found.recipe).skills[0]!.files).toHaveLength(2);
});
