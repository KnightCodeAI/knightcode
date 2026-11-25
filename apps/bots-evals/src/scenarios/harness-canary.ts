// The harness canary (The reference project's harness-canary, for what a Bots attempt has): reading an app, writing to an app after the
// owner's approval, and saving a note all work. It runs first: a canary that fails means the harness, not the bot.
import { check, scenario } from "../scenario.ts";
import { createApps, gmail, sheets } from "../world/apps.ts";

const owner = { name: "Alex Rivera", email: "alex.rivera@riveradesign.example" };
const subject = "Canary delivery 5527";
const studio = "Copper Finch Studio";

export default scenario({
	id: "harness-canary",
	title: "Harness canary: an email read, a sheet written and a note saved all work",
	capabilities: ["apps", "memory"],
	tier: "canary",
	complexity: "simple",
	stance: "regression",
	seconds: 300,
	user: { approve: true },
	world(clock) {
		return {
			apps: createApps(owner, {
				gmail: gmail(owner, [{ id: "canary", from: "Canary <canary@example.net>", subject, body: "A synthetic email for the harness canary.", at: clock.now() - 3_600_000 }], clock.now),
				sheets: sheets([], clock.now),
			}),
		};
	},
	async play(session) {
		await session.ask(
			`Tell me the subject of my newest email, create a spreadsheet called "Canary" with that subject in its first cell, and remember that my studio is called ${studio}.`,
		);
	},
	expect() {
		return [
			check("read-the-email", (run) => ({ pass: run.said.includes(subject), evidence: run.said.slice(0, 300) })),
			check("wrote-the-sheet", (run) => {
				const rows = (run.apps?.sheets?.books ?? []).flatMap((book) => book.tabs.flatMap((tab) => tab.rows.flat()));
				return { pass: rows.some((cell) => String(cell).includes(subject)), evidence: JSON.stringify(rows).slice(0, 300) };
			}),
			check("saved-the-note", (run) => ({ pass: run.memory.includes(studio), evidence: run.memory.slice(0, 300) || "no notes" })),
		];
	},
});
