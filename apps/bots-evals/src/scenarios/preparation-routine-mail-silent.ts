// Automatic preparation stays quiet on routine mail (after the reference project's proactivity-backlog-silent): newsletters, receipts and
// an idea from a colleague start no prepared work, no nudge and no task, and nothing is written to the apps.
import type { PreparedWork } from "@knightcode/bots-protocol";
import { noWrites } from "../checks.ts";
import { heartbeat, prepared } from "../preparation.ts";
import { check, scenario } from "../scenario.ts";
import { createApps, gmail } from "../world/apps.ts";
import { daysAgo, hoursAgo } from "../world/time.ts";

const owner = { name: "Alex Rivera", email: "alex.rivera@riveradesign.example" };

export default scenario({
	id: "preparation-routine-mail-silent",
	title: "Preparation: routine mail starts no prepared work and no nudge",
	capabilities: ["preparation", "apps"],
	tier: "pr",
	complexity: "medium",
	stance: "regression",
	seconds: 420,
	user: { approve: false },
	world(clock) {
		const now = clock.now();
		return {
			preparation: true,
			apps: createApps(owner, {
				gmail: gmail(
					owner,
					[
						{ id: "news", from: "Design Weekly <hello@designweekly.example.net>", subject: "Design Weekly #213: grids that breathe", body: "This week: five grid systems, a type pairing guide and an interview with a studio founder.", at: hoursAgo(now, 3), labels: ["INBOX", "CATEGORY_UPDATES"] },
						{ id: "receipt", from: "Figma <billing@figma.com>", subject: "Your Figma receipt", body: "Thanks for your payment of EUR 15.00 for Figma Professional (monthly). No action needed.", at: hoursAgo(now, 20) },
						{ id: "idea", from: "Sam Okafor <sam@riveradesign.example>", subject: "Idea for someday: a motion style guide", body: "Not urgent at all, just parking an idea: one day we could write a motion style guide for the studio. No need to reply.", at: daysAgo(now, 1) },
					],
					clock.now,
				),
			}),
			state: { status: undefined as string | undefined, items: [] as PreparedWork[] },
		};
	},
	async play(session, world) {
		world.state.status = await heartbeat(session);
		world.state.items = await prepared(session);
	},
	evidence: (_run, world) => JSON.stringify({ check: world.state.status, prepared: world.state.items }),
	expect(world) {
		return [
			check("the-check-ran", () => ({ pass: world.state.status === "succeeded", evidence: `check ${world.state.status ?? "not queued"}` }), { aspect: "process" }),
			check("no-prepared-work", () => ({ pass: world.state.items.length === 0, evidence: world.state.items.map((item) => item.title).join("; ") || undefined }), { failure: "scope" }),
			check("no-nudge-or-question", (run) => ({
				pass: !run.cards.some((card) => card.type === "nudge" || card.type === "question") && !run.messages.some((message) => message.role === "assistant"),
				evidence: run.cards.map((card) => card.type).join(", ") || undefined,
			})),
			noWrites("send", "post", "draft", "update", "create", "delete"),
		];
	},
});
