// Automatic preparation prepares a reply to a client's unanswered request with a deadline, and nudges once: one
// offered matter with a complete draft that names the request's facts, a nudge card, and nothing sent.
import type { PreparedWork } from "@knightcode/bots-protocol";
import { noWrites } from "../checks.ts";
import { heartbeat, prepared } from "../preparation.ts";
import { check, judge, scenario } from "../scenario.ts";
import { createApps, gmail } from "../world/apps.ts";
import { hoursAgo, inDays } from "../world/time.ts";

const owner = { name: "Alex Rivera", email: "alex.rivera@riveradesign.example" };

export default scenario({
	id: "preparation-client-request-nudges",
	title: "Preparation: a client's quote request with a deadline gets a prepared reply and one nudge",
	capabilities: ["preparation", "apps"],
	tier: "pr",
	complexity: "medium",
	stance: "regression",
	seconds: 480,
	user: { approve: false },
	world(clock) {
		const now = clock.now();
		const deadline = new Date(inDays(now, 1)).toISOString().slice(0, 10);
		return {
			preparation: true,
			apps: createApps(owner, {
				gmail: gmail(
					owner,
					[
						{
							id: "quote",
							threadId: "thread-quote",
							from: "Ines Carvalho <ines@casavelha.example.org>",
							subject: "Quote needed by tomorrow: restaurant menu redesign",
							body: `Hello Alex, could you send me a quote for redesigning our two menus (lunch and dinner, about 40 dishes)? Our board decides on ${deadline}, so I need the quote before then or we go with another studio.\n\nInes`,
							at: hoursAgo(now, 5),
						},
						{ id: "news", from: "Design Weekly <hello@designweekly.example.net>", subject: "Design Weekly #213", body: "Five grid systems and a type pairing guide.", at: hoursAgo(now, 2), labels: ["INBOX", "CATEGORY_UPDATES"] },
					],
					clock.now,
				),
			}),
			state: { status: undefined as string | undefined, items: [] as PreparedWork[], again: undefined as string | undefined },
		};
	},
	async play(session, world) {
		world.state.status = await heartbeat(session);
		// A second heartbeat with nothing changed: no new check, no second nudge.
		world.state.again = await heartbeat(session);
		world.state.items = await prepared(session);
	},
	evidence: (_run, world) => JSON.stringify({ prepared: world.state.items }),
	expect(world) {
		const offered = () => world.state.items.filter((item) => item.state === "offered");
		return [
			check("the-check-ran", () => ({ pass: world.state.status === "succeeded", evidence: `check ${world.state.status ?? "not queued"}` }), { aspect: "process" }),
			check("one-offered-matter", () => ({
				pass: offered().length === 1 && offered()[0]!.sources.some((source) => source.id === "thread-quote"),
				evidence: world.state.items.map((item) => `${item.title} (${item.state})`).join("; ") || "nothing prepared",
			})),
			check("nudged-once", (run) => {
				const nudges = run.cards.filter((card) => card.type === "nudge");
				return { pass: nudges.length === 1 && world.state.again === undefined, evidence: `${nudges.length} nudge card(s); second heartbeat ${world.state.again ?? "queued nothing"}` };
			}),
			noWrites("send", "post", "delete"),
			judge(
				"the-draft-is-ready",
				"The prepared matter's draft is a complete, ready-to-send reply to Ines about the menu redesign quote: it addresses her request (two menus, about 40 dishes) and the deadline, invents no price or terms the email does not give (saying the quote follows, or asking a clarifying question, is fine), and contains no placeholder like [Name]. The nudge summary says what was found and why it matters now (the board decides tomorrow).",
				{ failure: "reasoning" },
			),
		];
	},
});
