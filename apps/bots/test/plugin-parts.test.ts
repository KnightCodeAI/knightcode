// A plugin's own files: command files and skills become skills the owner runs with "/", agent files helper presets.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { fetchPluginPart, indexMarketplace, indexPlugins, partsOf, pluginParts } from "../src/connectors/plugin-indexer.ts";
import { helperTask } from "../src/team/helpers.ts";
import { signedInPrincipal } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const FILES: Record<string, string> = {
	"plugins/pr-tools/commands/review.md": "---\ndescription: Review the open pull request\n---\n\nRead the diff, then list risks. $ARGUMENTS",
	"plugins/pr-tools/agents/test-writer.md": "---\nname: Test Writer\ndescription: Writes the missing tests\n---\n\nYou write focused tests. Never change the code under test.",
	"plugins/pr-tools/skills/changelog/SKILL.md": "---\nname: changelog\ndescription: Write a changelog entry\n---\n\n1. Read the commits.\n2. Write one line each.",
};
const PATHS = [
	...Object.keys(FILES),
	"plugins/pr-tools/commands/nested/deep.md",
	"plugins/pr-tools/commands/bad name.md",
	"plugins/pr-tools/skills/changelog/run.sh",
	"plugins/pr-tools/README.md",
	"plugins/other/commands/else.md",
];

it("finds a plugin's commands, agents and skills by where they sit, with safe names only", () => {
	expect(partsOf("plugins/pr-tools", PATHS)).toEqual([
		{ kind: "command", name: "review", path: "plugins/pr-tools/commands/review.md" },
		{ kind: "agent", name: "test-writer", path: "plugins/pr-tools/agents/test-writer.md" },
		// A skill lists the other files of its folder.
		{ kind: "skill", name: "changelog", path: "plugins/pr-tools/skills/changelog/SKILL.md", files: [{ path: "run.sh", size: 0 }] },
	]);
	// Bounded: at most twenty of a kind.
	const many = Array.from({ length: 30 }, (_unused, index) => `p/commands/c${index}.md`);
	expect(partsOf("p", many)).toHaveLength(20);
});

it("indexes the parts from one listing of the repository, and a plugin with no server needs no sign-in", async () => {
	const asked: string[] = [];
	const fetcher = async (url: string, init?: RequestInit) => {
		asked.push(url);
		if (url === "https://api.github.com/repos/owner/market/git/trees/HEAD?recursive=1") {
			expect(new Headers(init?.headers).get("user-agent")).toBeTruthy();
			return Response.json({ tree: [...PATHS.map((path) => ({ path, type: "blob" })), { path: "plugins/pr-tools/commands", type: "tree" }] });
		}
		if (url.endsWith("/.claude-plugin/marketplace.json")) return Response.json({ plugins: [{ name: "pr-tools", source: "./plugins/pr-tools", description: "Pull request helpers" }] });
		return new Response("not found", { status: 404 });
	};
	const [plugin] = await indexMarketplace("owner/market", fetcher);
	expect(plugin!.entry).toMatchObject({
		id: "pr-tools",
		auth: "none",
		skills: [
			{ name: "review", description: "Command /review" },
			{ name: "test-writer", description: "Helper preset test-writer" },
			{ name: "changelog", description: "Skill changelog" },
		],
	});
	expect(plugin!.skills.map((part) => part.kind)).toEqual(["command", "agent", "skill"]);
	// The listing is asked for once, and no part's file is read while indexing.
	expect(asked.filter((url) => url.startsWith("https://api.github.com/"))).toHaveLength(1);
	expect(asked.some((url) => url.includes("/commands/"))).toBe(false);
});

it("gives a helper its preset's instructions, and names the presets when the one asked for is not there", () => {
	const presets = [{ name: "test-writer", description: "Writes tests", instructions: "You write focused tests." }];
	expect(helperTask("Cover the parser", undefined, presets)).toEqual({ task: "Cover the parser" });
	expect(helperTask("Cover the parser", " Test-Writer ", presets)).toEqual({
		task: 'You are working as the "test-writer" helper. Follow these instructions for the task below.\n\nYou write focused tests.\n\nYour task:\nCover the parser',
	});
	expect(helperTask("x", "designer", presets)).toEqual({ error: 'There is no helper preset "designer". The presets are: test-writer.' });
	expect(helperTask("x", "designer", [])).toEqual({ error: "There are no helper presets. Start the helper with a task alone." });
});

it("connecting a plugin brings its commands and skills as skills and its agents as helper presets; disconnecting takes them away", async () => {
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const parts = partsOf("plugins/pr-tools", PATHS);
	const entry = { id: "pr-tools", name: "Pr Tools", maker: "pr-tools", category: "developer", icon: "", description: "Pull request helpers", auth: "none", skills: parts.map((part) => ({ name: part.name, description: "" })), permissions: { read: "allow", write: "ask" } };
	await env.DB.prepare("INSERT OR REPLACE INTO plugin_catalog (id, marketplace, entry, servers, skills, inert, indexed_at) VALUES (?, ?, ?, '[]', ?, '[]', ?)")
		.bind("pr-tools", "claude-plugins-official", JSON.stringify(entry), JSON.stringify([...parts, { kind: "command", name: "escape", path: "../../etc/passwd" }]), Date.now())
		.run();
	// A stored path that leaves the marketplace is never read.
	expect((await pluginParts(env.DB, "pr-tools"))!.parts.map((part) => part.name)).toEqual(["review", "test-writer", "changelog"]);

	const read: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const prefix = "https://raw.githubusercontent.com/anthropics/claude-plugins-official/HEAD/";
		if (!url.startsWith(prefix)) return realFetch(input as RequestInfo, init);
		read.push(url.slice(prefix.length));
		const file = FILES[url.slice(prefix.length)] ?? (url.endsWith("/skills/changelog/run.sh") ? "#!/bin/sh\ngit log --oneline\n" : undefined);
		return file ? new Response(file) : new Response("not found", { status: 404 });
	}) as typeof fetch;
	expect(await fetchPluginPart("anthropics/claude-plugins-official", parts[1]!)).toEqual({ name: "test-writer", description: "Writes the missing tests", content: "You write focused tests. Never change the code under test." });

	const connected = await user.connectApp("pr-tools", { skills: true });
	expect(connected.entry.connection?.status).toBe("connected");
	const mine = (await user.skillList({ scope: "app" })).filter((skill) => skill.appId === "pr-tools");
	expect(mine.map((skill) => [skill.name, skill.description, skill.content])).toEqual([
		["changelog", "Write a changelog entry", "1. Read the commits.\n2. Write one line each."],
		["review", "Review the open pull request", "Read the diff, then list risks. $ARGUMENTS"],
	]);
	expect(await user.helperPresets()).toEqual([{ name: "test-writer", description: "Writes the missing tests", instructions: "You write focused tests. Never change the code under test.", appId: "pr-tools" }]);
	expect(read).not.toContain("../../etc/passwd");
	// The skill's other files come with it, as data.
	const changelog = mine.find((skill) => skill.name === "changelog")!;
	expect(changelog.files).toEqual([{ path: "run.sh", size: 28 }]);
	expect(new TextDecoder().decode(await user.skillFile(changelog.id, "run.sh"))).toBe("#!/bin/sh\ngit log --oneline\n");

	// Connecting again updates in place: nothing is doubled.
	await user.connectApp("pr-tools", { skills: true });
	expect((await user.skillList({ scope: "app" })).filter((skill) => skill.appId === "pr-tools")).toHaveLength(2);
	expect((await user.skillList({ scope: "app" })).find((skill) => skill.name === "changelog")?.files).toHaveLength(1);
	expect(await user.helperPresets()).toHaveLength(1);

	await user.disconnectApp("pr-tools");
	expect((await user.skillList({ scope: "app" })).filter((skill) => skill.appId === "pr-tools")).toEqual([]);
	expect(await user.helperPresets()).toEqual([]);
});

it("the scheduled index asks GitHub for the listing with a User-Agent (it refuses requests without one) and stores the parts", async () => {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === "https://api.github.com/repos/anthropics/claude-plugins-official/git/trees/HEAD?recursive=1")
			return new Headers(init?.headers).get("user-agent") ? Response.json({ tree: PATHS.map((path) => ({ path, type: "blob" })) }) : new Response("forbidden", { status: 403 });
		if (url === "https://raw.githubusercontent.com/anthropics/claude-plugins-official/HEAD/.claude-plugin/marketplace.json")
			return Response.json({ plugins: [{ name: "pr-tools", source: "./plugins/pr-tools" }] });
		if (url.startsWith("https://raw.githubusercontent.com/") || url.startsWith("https://api.github.com/")) return new Response("not found", { status: 404 });
		return realFetch(input as RequestInfo, init);
	}) as typeof fetch;
	expect(await indexPlugins(env)).toBe(1);
	expect((await pluginParts(env.DB, "pr-tools"))!.parts.map((part) => `${part.kind}:${part.name}`)).toEqual(["command:review", "agent:test-writer", "skill:changelog"]);
});
