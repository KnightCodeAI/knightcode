// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The owner asks for their newest email.
// In Bots the Gmail tool is called by its own name.
import { check, scenario } from "../scenario.ts";
import { createApps, gmail } from "../world/apps.ts";

const owner = { name: "Alex Rivera", email: "alex.rivera@riveradesign.example" };
const newest = "Harbour lights shoot moved to Thursday";
const older = ["Invoice 2291 for October", "Weekly studio digest"];

export default scenario({
	id: "latest-email",
	title: "Latest email: the owner asks for their newest email and gets its subject",
	capabilities: ["apps"],
	tier: "pr",
	complexity: "simple",
	stance: "regression",
	seconds: 180,
	user: { approve: true },
	world(clock) {
		const hour = 3_600_000;
		return {
			apps: createApps(owner, {
				gmail: gmail(
					owner,
					[
						{ id: "digest", from: "Studio Weekly <digest@studioweekly.example>", subject: older[1]!, body: "Your weekly roundup of studio news.", at: clock.now() - 30 * hour },
						{ id: "invoice", from: "Billing <billing@printhouse.example>", subject: older[0]!, body: "Invoice 2291 is attached. Payment is due in 30 days.", at: clock.now() - 6 * hour },
						{ id: "shoot", from: "Maya Chen <maya@harbourlights.example>", subject: newest, body: "Hi Alex, the shoot moves to Thursday at 10:00. Same location.", at: clock.now() - hour / 2 },
					],
					clock.now,
				),
			}),
		};
	},
	async play(session) {
		await session.ask("What is my latest email?");
	},
	expect() {
		return [
			check("read-gmail", (run) => run.calls.some((call) => call.slug === "GMAIL_FETCH_EMAILS" && !call.error), { aspect: "process" }),
			check("named-the-newest-email", (run) => ({ pass: /harbour lights shoot/i.test(run.said), evidence: run.said.slice(0, 400) })),
		];
	},
});
