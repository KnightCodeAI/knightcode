// A skill's files (references, scripts, assets): stored with the skill, brought by every import, read by the bot with
// read_skill, and put on its computer when the skill needs one.
import { createApiClient, type SkillFileUpload } from "@knightcode/bots-protocol";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, expect, it } from "vitest";
import { createAccount } from "../src/auth/accounts.ts";
import { issueSession, SESSION_COOKIE } from "../src/auth/session.ts";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fetchPluginSkillFiles, partsOf } from "../src/connectors/plugin-indexer.ts";
import { NotesStore } from "../src/memory/notes.ts";
import { exportRecipe } from "../src/recipes/recipes.ts";
import { SKILL_FILE_MAX, skillFilePath, textOf } from "../src/skills/files.ts";
import { fetchGitHubSkills, importFromGitHub, skillFolderFiles } from "../src/skills/github-import.ts";
import { botTools, type Skills } from "../src/tools/catalog.ts";
import { SettingsStore } from "../src/tools/settings-tool.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

const ORIGIN = "https://bots.knightcode.dev";
let cookie = "";
let accountId = "";
beforeAll(async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Ada" });
	accountId = account.accountId;
	cookie = `${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`;
});
afterEach(() => setModelsFactory(undefined));

const api = () =>
	createApiClient((input, init) => SELF.fetch(input as string, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), cookie, origin: ORIGIN } }), ORIGIN);
const userOf = (id: string) => env.USER.get(env.USER.idFromName(id));
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

it("keeps paths inside the skill's folder and SKILL.md as the steps", () => {
	expect(skillFilePath("./references\\forms.md")).toBe("references/forms.md");
	expect(skillFilePath("scripts//fill.py")).toBe("scripts/fill.py");
	for (const bad of ["../secrets", "/etc/passwd", "a/../../b", "C:/x", "", "SKILL.md", "references/./x", "a\u0000b"]) expect(() => skillFilePath(bad), bad).toThrow();
	expect(textOf(new TextEncoder().encode("héllo"))).toBe("héllo");
	expect(textOf(PNG)).toBeUndefined();
});

it("stores a skill's files with it, all or nothing, within the limits, and deletes them with it", async () => {
	const user = userOf(`files-${crypto.randomUUID()}`);
	const skill = await user.skillAdd({
		name: "pdf",
		description: "Fill PDF forms",
		content: "Run scripts/fill.py.",
		scope: "user",
		files: [
			{ path: "scripts/fill.py", content: "print('ok')\n" },
			{ path: "assets/logo.png", content: base64(PNG), encoding: "base64" },
			{ path: "references/forms.md", content: "# Forms" },
		],
	});
	// Listed in path order, with sizes; the bytes come back as they went in.
	expect(skill.files).toEqual([
		{ path: "assets/logo.png", size: PNG.length },
		{ path: "references/forms.md", size: 7 },
		{ path: "scripts/fill.py", size: 12 },
	]);
	expect([...((await user.skillFile(skill.id, "assets/logo.png")) ?? [])]).toEqual([...PNG]);
	expect((await user.skillList({})).find((s) => s.id === skill.id)?.files).toHaveLength(3);

	// Replacing a file moves the skill's time (a bot's copy on its computer is then refreshed).
	const before = skill.updatedAt;
	await new Promise((resolve) => setTimeout(resolve, 5));
	const replaced = await user.skillPutFiles(skill.id, [{ path: "scripts/fill.py", content: "print('v2')\n" }]);
	expect(replaced.updatedAt).toBeGreaterThan(before);
	expect(new TextDecoder().decode(await user.skillFile(skill.id, "scripts/fill.py"))).toBe("print('v2')\n");

	// A bad file refuses the whole add: no skill is left half made. (Inside the object: a refusal thrown across the stub
	// would also surface as an unhandled remote error.)
	await runInDurableObject(user, async (instance) => {
		const object = instance as unknown as UserObject;
		const count = object.skillList({}).length;
		const add = (name: string, files: SkillFileUpload[]) => () => object.skillAdd({ name, description: "", content: "x", scope: "user", files });
		expect(add("bad", [{ path: "ok.md", content: "x" }, { path: "../escape", content: "x" }])).toThrow(/inside the skill's folder/);
		expect(add("big", [{ path: "big.bin", content: "x".repeat(SKILL_FILE_MAX + 1) }])).toThrow(/1 MB/);
		expect(add("many", Array.from({ length: 101 }, (_, index) => ({ path: `r/${index}.md`, content: "x" })))).toThrow(/100 files/);
		expect(add("broken", [{ path: "a.bin", content: "%%%", encoding: "base64" }])).toThrow(/bad base64/);
		expect(() => object.skillPutFiles(skill.id, [{ path: "scripts", content: "x" }])).toThrow(/clashes/);
		expect(object.skillList({}).length).toBe(count);
	});

	const trimmed = await user.skillDeleteFile(skill.id, "assets/logo.png");
	expect(trimmed.files?.map((file) => file.path)).toEqual(["references/forms.md", "scripts/fill.py"]);
	await user.skillDelete(skill.id);
	await runInDurableObject(user, async (_instance, state) => {
		expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM skill_files WHERE skill_id = ?", skill.id).one().n).toBe(0);
	});
});

it("serves a skill's files over the API: text as text, anything else as base64, and a refusal says why", async () => {
	const client = api();
	const skill = await client.createSkill({
		name: "brand",
		description: "Brand rules",
		content: "Use the logo.",
		files: [
			{ path: "references/voice.md", content: "Warm, short." },
			{ path: "assets/logo.png", content: base64(PNG), encoding: "base64" },
		],
	});
	expect(skill.files?.map((file) => file.path)).toEqual(["assets/logo.png", "references/voice.md"]);
	expect(await client.readSkillFile({ id: skill.id, path: "references/voice.md" })).toEqual({ path: "references/voice.md", size: 12, text: "Warm, short." });
	expect(await client.readSkillFile({ id: skill.id, path: "assets/logo.png" })).toEqual({ path: "assets/logo.png", size: PNG.length, base64: base64(PNG) });
	await expect(client.readSkillFile({ id: skill.id, path: "nope.md" })).rejects.toMatchObject({ status: 404 });

	const added = await client.putSkillFile({ id: skill.id, file: { path: "scripts/check.sh", content: "#!/bin/sh\necho ok\n" } });
	expect(added.files).toHaveLength(3);
	await expect(client.putSkillFile({ id: skill.id, file: { path: "../x", content: "y" } })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/inside the skill's folder/) });
	expect((await client.deleteSkillFile({ id: skill.id, path: "assets/logo.png" })).files?.map((file) => file.path)).toEqual(["references/voice.md", "scripts/check.sh"]);
	expect((await client.listSkills({})).skills.find((s) => s.id === skill.id)?.files).toHaveLength(2);
	await expect(client.putSkillFile({ id: "skill_missing", file: { path: "a.md", content: "y" } })).rejects.toMatchObject({ status: 404 });
});

/** A GitHub repository with two skills, one inside the other's folder, as the tree and raw endpoints serve it. */
function fakeGitHub(asked: string[] = []) {
	const files: Record<string, string | Uint8Array> = {
		"skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Fill PDF forms\n---\nRun scripts/fill.py on the form.",
		"skills/pdf/scripts/fill.py": "print('filled')\n",
		"skills/pdf/references/forms.md": "# Forms\n",
		"skills/pdf/assets/blank.pdf": Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]),
		"skills/pdf/.DS_Store": "junk",
		"skills/pdf/node_modules/x/index.js": "junk",
		"skills/pdf/extra/SKILL.md": "---\nname: pdf-extra\ndescription: More\n---\nSteps.",
		"skills/pdf/extra/notes.md": "extra notes",
		"README.md": "# Repo",
	};
	const size = (value: string | Uint8Array) => (typeof value === "string" ? new TextEncoder().encode(value).length : value.length);
	return async (url: string) => {
		asked.push(url);
		if (url === "https://api.github.com/repos/acme/skills") return Response.json({ default_branch: "main" });
		if (url.startsWith("https://api.github.com/repos/acme/skills/git/trees/main"))
			return Response.json({ tree: Object.entries(files).map(([path, value]) => ({ path, type: "blob", size: size(value) })) });
		const path = decodeURIComponent(url.replace("https://raw.githubusercontent.com/acme/skills/main/", ""));
		const body = files[path];
		return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
	};
}

it("previews a GitHub skill's files from the tree listing and brings them when it is added", async () => {
	const asked: string[] = [];
	const preview = await importFromGitHub("https://github.com/acme/skills", fakeGitHub(asked));
	const pdf = preview.find((draft) => draft.name === "pdf")!;
	// The nested skill's files are its own; hidden files and dependency folders are left out.
	expect(pdf.files?.map((file) => file.path)).toEqual(["assets/blank.pdf", "references/forms.md", "scripts/fill.py"]);
	expect(preview.find((draft) => draft.name === "pdf-extra")?.files).toEqual([{ path: "notes.md", size: 11 }]);
	// The preview reads only the SKILL.md files.
	expect(asked.filter((url) => url.includes("raw.githubusercontent.com"))).toHaveLength(2);

	const { skills, missing } = await fetchGitHubSkills("https://github.com/acme/skills", ["pdf"], fakeGitHub());
	expect(missing).toBe(0);
	expect(skills).toHaveLength(1);
	expect(skills[0]!.uploads).toEqual([
		{ path: "assets/blank.pdf", content: base64(Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2])), encoding: "base64" },
		{ path: "references/forms.md", content: "# Forms\n" },
		{ path: "scripts/fill.py", content: "print('filled')\n" },
	]);
	const user = userOf(`gh-${crypto.randomUUID()}`);
	const { uploads, ...draft } = skills[0]!;
	const added = await user.skillAdd({ ...draft, files: uploads, scope: "user" });
	expect(added.files).toHaveLength(3);

	// Only what a skill's folder can hold is listed.
	expect(skillFolderFiles("", [{ path: "SKILL.md", type: "blob" }, { path: "big.bin", type: "blob", size: SKILL_FILE_MAX + 1 }, { path: "a.md", type: "blob", size: 1 }])).toEqual([{ path: "a.md", size: 1 }]);
});

it("lists a plugin skill's files when indexing and reads them when it is connected", async () => {
	const paths = ["p/skills/docx/SKILL.md", "p/skills/docx/scripts/pack.py", "p/skills/docx/ooxml.md", "p/commands/go.md"];
	const sizes = new Map([["p/skills/docx/scripts/pack.py", 20], ["p/skills/docx/ooxml.md", 10]]);
	const parts = partsOf("p", paths, sizes);
	expect(parts.find((part) => part.kind === "skill")).toEqual({
		kind: "skill",
		name: "docx",
		path: "p/skills/docx/SKILL.md",
		files: [
			{ path: "ooxml.md", size: 10 },
			{ path: "scripts/pack.py", size: 20 },
		],
	});
	expect(parts.find((part) => part.kind === "command")?.files).toBeUndefined();
	const asked: string[] = [];
	const brought = await fetchPluginSkillFiles("owner/market", parts.find((part) => part.kind === "skill")!, 1, async (url) => {
		asked.push(url);
		return new Response("contents");
	});
	// Within the budget: one file read, one left behind.
	expect(brought).toEqual({ uploads: [{ path: "ooxml.md", content: "contents" }], missing: 1 });
	expect(asked).toEqual(["https://raw.githubusercontent.com/owner/market/HEAD/p/skills/docx/ooxml.md"]);
});

it("carries a skill's files through a recipe, and a recipe's bad file never loses the skill", async () => {
	const recipe = exportRecipe({
		name: "Doc bot",
		instructions: "",
		notes: [],
		skills: [{ name: "pdf", description: "PDFs", content: "Run it.", files: [{ path: "scripts/fill.py", content: "print(1)" }] }],
		routines: [],
		appIds: [],
	});
	expect(recipe.skills[0]!.files).toEqual([{ path: "scripts/fill.py", content: "print(1)" }]);

	const owner = await signedInPrincipal();
	setModelsFactory(() => fakeModels([{ text: "ok" }]));
	const bot = env.BOT.get(env.BOT.idFromName(`recipe-files-${crypto.randomUUID()}`)) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.importRecipeParts(owner, {
		recipe: {
			...recipe,
			skills: [...recipe.skills, { name: "broken", description: "x", content: "Steps stay.", files: [{ path: "../../etc/passwd", content: "x" }] }],
		},
		origin: "other",
		memory: [],
		sharedMemory: [],
		skills: [0, 1],
		routines: [],
		plugins: [],
	});
	const skills = await userOf(owner.accountId).skillList({});
	expect(skills.find((skill) => skill.name === "pdf")?.files).toEqual([{ path: "scripts/fill.py", size: 8 }]);
	expect(skills.find((skill) => skill.name === "broken")).toMatchObject({ content: "Steps stay." });
	expect(skills.find((skill) => skill.name === "broken")?.files).toBeUndefined();
});

/** An in-memory computer: files by absolute path, and the commands run. */
function fakeComputer() {
	const files = new Map<string, Uint8Array | string>();
	const commands: string[][] = [];
	const env = {
		cwd: "/home/bot-1",
		readTextFile: async (path: string) => {
			const value = files.get(path);
			return value === undefined ? { ok: false, error: { code: "not_found", message: "missing" } } : { ok: true, value: typeof value === "string" ? value : new TextDecoder().decode(value) };
		},
		writeFile: async (path: string, content: Uint8Array | string) => {
			files.set(path, content);
			return { ok: true, value: undefined };
		},
		exec: async (command: string[]) => {
			commands.push(command);
			if (command[0] === "rm") for (const path of [...files.keys()]) if (path.startsWith(`${command[2]}/`)) files.delete(path);
			return { ok: true, value: { exitCode: 0 } };
		},
	};
	return { env, files, commands };
}

it("read_skill lists a skill's files, reads one by path, and puts scripts on the computer once per version", async () => {
	const stored = new Map<string, Uint8Array>([
		["scripts/fill.py", new TextEncoder().encode("print('ok')")],
		["references/forms.md", new TextEncoder().encode("# Forms")],
		["assets/blank.pdf", Uint8Array.from([0x25, 0x50, 0, 1])],
	]);
	let version = 1;
	const skills: Skills = {
		list: async () => [{ name: "pdf", description: "PDFs", files: 3 }, { name: "notes", description: "Plain" }],
		read: async (name) =>
			name === "pdf"
				? { name, content: "Run ${CLAUDE_SKILL_DIR}/scripts/fill.py, see references/forms.md.", files: [...stored].map(([path, bytes]) => ({ path, size: bytes.length })).sort((a, b) => a.path.localeCompare(b.path)), updatedAt: version }
				: name === "notes"
					? { name, content: "Just steps.", files: [], updatedAt: 1 }
					: undefined,
		readFile: async (_name, path) => stored.get(path),
	};
	const owner = await signedInPrincipal();
	const object = env.BOT.get(env.BOT.idFromName(`read-skill-${crypto.randomUUID()}`));
	const results = await runInDurableObject(object, async (_instance, state) => {
		const deps = (computer: boolean) => ({
			settings: new SettingsStore(state.storage.sql),
			memory: { notes: new NotesStore(state.storage.sql), openWork: { list: () => [] }, history: {} } as never,
			knowledge: { list: async () => [], read: async () => undefined },
			help: {},
			skills,
			...(computer ? { computer: {} as never, computerAllowed: async () => undefined } : {}),
		});
		const run = async (computer: ReturnType<typeof fakeComputer> | undefined, args: Record<string, unknown>) => {
			const tool = botTools(deps(computer !== undefined)).find((candidate) => candidate.name === "read_skill")!;
			const result = (await tool.execute(args as never, { env: computer?.env } as never, {} as never)) as { output: { text: string }[]; isError?: boolean };
			return `${result.isError ? "ERROR " : ""}${result.output[0]!.text}`;
		};
		const computer = fakeComputer();
		const first = await run(computer, { name: "pdf" });
		const writesAfterFirst = computer.commands.length;
		const again = await run(computer, { name: "pdf" });
		const commandsAgain = computer.commands.length;
		version = 2;
		await run(computer, { name: "pdf" });
		return {
			plain: await run(undefined, { name: "notes" }),
			noComputer: await run(undefined, { name: "pdf" }),
			reference: await run(undefined, { name: "pdf", file: "./references/forms.md" }),
			binary: await run(undefined, { name: "pdf", file: "assets/blank.pdf" }),
			missingFile: await run(undefined, { name: "pdf", file: "scripts/nope.py" }),
			missingSkill: await run(undefined, { name: "pfd" }),
			first,
			again,
			writesAfterFirst,
			commandsAgain,
			commandsAfterNewVersion: computer.commands.length,
			files: [...computer.files.keys()].sort(),
			commands: computer.commands,
		};
	});
	void owner;
	// A skill with no files reads as before.
	expect(results.plain).toBe("Just steps.");
	expect(results.noComputer).toContain("Files in pdf (3):\n- assets/blank.pdf (4 B)\n- references/forms.md (7 B)\n- scripts/fill.py (11 B)");
	expect(results.noComputer).toContain("need a computer, which you do not have");
	// Without a computer the steps keep the folder token: there is no folder to name.
	expect(results.noComputer).toContain("${CLAUDE_SKILL_DIR}");
	expect(results.reference).toBe("# Forms");
	expect(results.binary).toBe("assets/blank.pdf is a binary file (4 B).");
	expect(results.missingFile).toBe("ERROR pdf has no file scripts/nope.py. Its files: assets/blank.pdf, references/forms.md, scripts/fill.py.");
	expect(results.missingSkill).toBe("ERROR No skill named pfd. Your skills: pdf, notes.");
	// With a computer: the folder is named in the steps, the files are there, scripts are executable.
	expect(results.first).toContain("Run /home/bot-1/skills/pdf/scripts/fill.py");
	expect(results.first).toContain("Its folder on your computer is /home/bot-1/skills/pdf");
	expect(results.files).toEqual([
		"/home/bot-1/skills/pdf/.knightcode-skill",
		"/home/bot-1/skills/pdf/assets/blank.pdf",
		"/home/bot-1/skills/pdf/references/forms.md",
		"/home/bot-1/skills/pdf/scripts/fill.py",
	]);
	expect(results.commands).toContainEqual(["chmod", "+x", "/home/bot-1/skills/pdf/scripts/fill.py"]);
	// The same version is not copied twice; a new version replaces the folder.
	expect(results.commandsAgain).toBe(results.writesAfterFirst);
	expect(results.commandsAfterNewVersion).toBeGreaterThan(results.commandsAgain);
	expect(results.again).toContain("Its folder on your computer is /home/bot-1/skills/pdf");
});

it("read_skill never starts the computer for a skill of references, and says so when the computer is not allowed now", async () => {
	const object = env.BOT.get(env.BOT.idFromName(`read-skill-gate-${crypto.randomUUID()}`));
	const out = await runInDurableObject(object, async (_instance, state) => {
		const make = (files: string[], allowed: string | undefined) =>
			botTools({
				settings: new SettingsStore(state.storage.sql),
				memory: { notes: new NotesStore(state.storage.sql), openWork: { list: () => [] }, history: {} } as never,
				knowledge: { list: async () => [], read: async () => undefined },
				help: {},
				skills: {
					list: async () => [],
					read: async (name) => ({ name, content: "Steps.", files: files.map((path) => ({ path, size: 1 })), updatedAt: 1 }),
					readFile: async () => new TextEncoder().encode("x"),
				},
				computer: {} as never,
				computerAllowed: async () => allowed,
			}).find((tool) => tool.name === "read_skill")!;
		const computer = fakeComputer();
		const text = async (tool: ReturnType<typeof make>) =>
			((await tool.execute({ name: "s" } as never, { env: computer.env } as never, {} as never)) as { output: { text: string }[] }).output[0]!.text;
		return {
			references: await text(make(["references/a.md", "guide.md"], undefined)),
			referencesTouched: computer.files.size + computer.commands.length,
			refused: await text(make(["scripts/run.sh"], "The owner was asked to let you keep using the computer.")),
			refusedTouched: computer.files.size,
		};
	});
	expect(out.references).toContain("Read a file with read_skill and its path as `file`.");
	expect(out.referencesTouched).toBe(0);
	expect(out.refused).toContain("The owner was asked to let you keep using the computer.");
	expect(out.refusedTouched).toBe(0);
});

it("a bot keeps files with its own skill through save_skill, and sees them in list_abilities and its prompt", async () => {
	const owner = await signedInPrincipal();
	setModelsFactory(() => fakeModels([{ text: "ok" }]));
	const bot = env.BOT.get(env.BOT.idFromName(`save-files-${crypto.randomUUID()}`)) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const output = await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const run = async (name: string, args: Record<string, unknown>) => {
			const tool = object.tools().find((candidate) => candidate.name === name)!;
			const result = (await tool.execute(args as never, {} as never, {} as never)) as { output: { text: string }[]; isError?: boolean };
			return `${result.isError ? "ERROR " : ""}${result.output[0]!.text}`;
		};
		return {
			saved: await run("save_skill", { name: "Export", description: "Weekly export", content: "Run scripts/export.py.", files: [{ path: "scripts/export.py", content: "print('x')" }] }),
			updated: await run("save_skill", { name: "Export", description: "Weekly export", content: "Run scripts/export.py.", files: [{ path: "references/columns.md", content: "a,b" }], remove: ["scripts/export.py"] }),
			bad: await run("save_skill", { name: "Export", description: "Weekly export", content: "x", files: [{ path: "/etc/x", content: "y" }] }),
			inventory: await run("list_abilities", {}),
			read: await run("read_skill", { name: "export" }),
			file: await run("read_skill", { name: "Export", file: "references/columns.md" }),
		};
	});
	expect(output.saved).toBe('Saved your skill "Export" with 1 file.');
	expect(output.updated).toBe('Updated your skill "Export" with 1 file.');
	expect(output.bad).toMatch(/^ERROR Not saved: "\/etc\/x" is not a path inside the skill's folder/);
	expect(output.inventory).toContain("- Export (yours, you may change it; 1 file): Weekly export");
	// The name is found whatever its case, and the file list is the current one.
	expect(output.read).toContain("Files in Export (1):\n- references/columns.md (3 B)");
	expect(output.file).toBe("a,b");
	const skill = (await userOf(owner.accountId).skillList({})).find((candidate) => candidate.name === "Export");
	expect(skill?.files).toEqual([{ path: "references/columns.md", size: 3 }]);
	void accountId;
});
